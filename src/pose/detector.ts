import { FilesetResolver, PoseLandmarker } from "@mediapipe/tasks-vision";
import { CONFIG, LANDMARK_INDEX } from "../config";
import type {
  BodyLandmarks,
  JointName,
  LandmarkPoint,
  PoseModelVariant,
  Rect,
} from "../types";
import {
  computeScaledSize,
  drawPaddedCropToCanvas,
  evaluateStrangerCheck,
  hasAllRequiredJoints,
  mapCropNormalizedToVideoPixel,
  type StrangerCheckContext,
} from "./crop";
import { unflipLandmarksInCrop } from "./careful";
import { VitPoseDetector, type VitPoseDtype } from "./vitpose";

export interface DetectionOutcome {
  landmarks: BodyLandmarks | null;
  hasAllRequiredJoints: boolean;
  /** 8部位それぞれの生スコア（0.5未満も集計用に保持、ポーズ未検出時は null） */
  rawScores: Record<JointName, number | null>;
  /** 胴の長さ以上ずれたが、揺れと判断して残したコマか */
  keptAsShake?: boolean;
  rejectReason?: "notDetected" | "hipDrift";
}

function createEmptyRawScores(): Record<JointName, number | null> {
  return {
    leftShoulder: null,
    rightShoulder: null,
    leftHip: null,
    rightHip: null,
    leftKnee: null,
    rightKnee: null,
    leftAnkle: null,
    rightAnkle: null,
  };
}

const JOINT_ENTRIES = Object.entries(LANDMARK_INDEX) as [JointName, number][];

/**
 * MediaPipe PoseLandmarker を使った骨格検出クラス。
 * 切り抜き位置が毎コマ動くため、runningMode: "IMAGE", numPoses: 1 で使う（設計書 4.3）。
 */
export class PoseDetector {
  private landmarker: PoseLandmarker | null = null;
  private vitpose: VitPoseDetector | null = null;
  private loadedVariant: PoseModelVariant | null = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private delegateUsed: "GPU" | "CPU" | "WebGPU" | "WASM" = "GPU";

  constructor() {
    this.canvas = document.createElement("canvas");
    const ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      throw new Error("2Dキャンバスの初期化に失敗しました");
    }
    this.ctx = ctx;
  }

  get delegate(): "GPU" | "CPU" | "WebGPU" | "WASM" {
    return this.delegateUsed;
  }

  get dtype(): string {
    if (this.loadedVariant === "vitpose") {
      return this.vitpose?.dtypeLabel ?? CONFIG.VITPOSE_DTYPE;
    }
    return "float16";
  }

  /**
   * 指定モデル（MediaPipe full / heavy または Hugging Face ViTPose）を読み込む。
   */
  async init(
    variant: PoseModelVariant = "full",
    onProgress?: (text: string) => void,
    vitposeDtype: VitPoseDtype = CONFIG.VITPOSE_DTYPE
  ): Promise<void> {
    if (this.loadedVariant === variant) {
      if (
        variant === "vitpose" &&
        this.vitpose &&
        this.vitpose.dtypeLabel === vitposeDtype
      ) {
        return;
      }
      if (variant !== "vitpose" && this.landmarker) return;
    }

    if (variant === "vitpose") {
      if (!this.vitpose) {
        this.vitpose = new VitPoseDetector();
      }
      await this.vitpose.init(onProgress, vitposeDtype);
      this.delegateUsed = this.vitpose.backendLabel;
      this.loadedVariant = "vitpose";
      return;
    }

    if (this.landmarker) {
      this.landmarker.close();
      this.landmarker = null;
      this.loadedVariant = null;
    }

    onProgress?.(`MediaPipe（${variant}）を読み込んでいます…`);
    const baseUrl = import.meta.env.BASE_URL;
    const wasmPath = `${baseUrl}wasm`;
    const modelFile =
      variant === "heavy"
        ? "pose_landmarker_heavy.task"
        : "pose_landmarker_full.task";
    const modelPath = `${baseUrl}models/${modelFile}`;

    const vision = await FilesetResolver.forVisionTasks(wasmPath);

    try {
      this.landmarker = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: modelPath,
          delegate: "GPU",
        },
        runningMode: "IMAGE",
        numPoses: 1,
      });
      this.delegateUsed = "GPU";
    } catch {
      // 一部の端末では WebGL/GPU 委譲が失敗することがあるため CPU にフォールバック
      this.landmarker = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: modelPath,
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        numPoses: 1,
      });
      this.delegateUsed = "CPU";
    }
    this.loadedVariant = variant;
  }

  /**
   * 動画の現在フレームから指定矩形を切り抜き、長辺 640px にリサイズして骨格を検出する。
   */
  async detectInCrop(
    video: HTMLVideoElement,
    crop: Rect,
    strangerCtx?: StrangerCheckContext | null,
    options?: { skipStrangerCheck?: boolean; flipHorizontal?: boolean }
  ): Promise<DetectionOutcome> {
    const skipStrangerCheck = options?.skipStrangerCheck ?? false;
    const flipHorizontal = options?.flipHorizontal ?? false;

    const scaled = computeScaledSize(
      crop.width,
      crop.height,
      CONFIG.CROP_MAX_EDGE_PX
    );
    if (
      this.canvas.width !== scaled.width ||
      this.canvas.height !== scaled.height
    ) {
      this.canvas.width = scaled.width;
      this.canvas.height = scaled.height;
    }

    // 動画の端ではみ出した部分は黒で埋め、横3：縦4を保つ（設計書 4.3）
    if (flipHorizontal) {
      this.ctx.save();
      this.ctx.translate(scaled.width, 0);
      this.ctx.scale(-1, 1);
      drawPaddedCropToCanvas(
        this.ctx,
        video,
        crop,
        scaled.width,
        scaled.height
      );
      this.ctx.restore();
    } else {
      drawPaddedCropToCanvas(
        this.ctx,
        video,
        crop,
        scaled.width,
        scaled.height
      );
    }

    if (this.loadedVariant === "vitpose") {
      if (!this.vitpose) {
        throw new Error("VitPoseDetector が初期化されていません");
      }
      const res = await this.vitpose.detectCanvas(
        this.canvas,
        crop,
        strangerCtx,
        skipStrangerCheck
      );
      if (flipHorizontal && res.landmarks) {
        return {
          ...res,
          landmarks: unflipLandmarksInCrop(res.landmarks, crop),
        };
      }
      return res;
    }

    if (!this.landmarker) {
      throw new Error("PoseDetector が初期化されていません");
    }

    const result = this.landmarker.detect(this.canvas);
    const pose = result.landmarks[0];
    if (!pose || pose.length === 0) {
      return {
        landmarks: null,
        hasAllRequiredJoints: false,
        rawScores: createEmptyRawScores(),
        rejectReason: "notDetected",
      };
    }

    // 4.4 の8部位を抽出し、4.5 (1) visibility < 0.5 は null にする（基準値 0.5 は変更しない）
    const body = {} as BodyLandmarks;
    const rawScores = createEmptyRawScores();
    for (const [joint, idx] of JOINT_ENTRIES) {
      const lm = pose[idx];
      const vis = lm?.visibility ?? 0;
      rawScores[joint] = lm && typeof lm.visibility === "number" ? lm.visibility : null;
      if (!lm || vis < CONFIG.MIN_VISIBILITY) {
        body[joint] = null;
      } else {
        const px = mapCropNormalizedToVideoPixel(lm.x, lm.y, crop);
        const point: LandmarkPoint = {
          x: px.x,
          y: px.y,
          visibility: vis,
        };
        body[joint] = point;
      }
    }

    const finalBody = flipHorizontal ? unflipLandmarksInCrop(body, crop) : body;

    // 4.3 (6) 位置だけで別人と決めず、胴の長さ比・ずれ上限・姿勢差で判定する（ViTPose と共通）
    if (!skipStrangerCheck) {
      const stranger = evaluateStrangerCheck(crop, finalBody, strangerCtx);
      if (stranger.isStranger) {
        return {
          landmarks: null,
          hasAllRequiredJoints: false,
          rawScores,
          rejectReason: "hipDrift",
        };
      }
      return {
        landmarks: finalBody,
        hasAllRequiredJoints: hasAllRequiredJoints(finalBody),
        rawScores,
        keptAsShake: stranger.keptAsShake,
      };
    }

    return {
      landmarks: finalBody,
      hasAllRequiredJoints: hasAllRequiredJoints(finalBody),
      rawScores,
    };
  }

  close(): void {
    this.landmarker?.close();
    this.landmarker = null;
    this.vitpose?.close();
    this.vitpose = null;
    this.loadedVariant = null;
  }
}
