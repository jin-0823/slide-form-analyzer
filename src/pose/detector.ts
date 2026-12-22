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
  hasAllRequiredJoints,
  isHipDriftExceeded,
  mapCropNormalizedToVideoPixel,
} from "./crop";

export interface DetectionOutcome {
  landmarks: BodyLandmarks | null;
  hasAllRequiredJoints: boolean;
  rejectReason?: "notDetected" | "hipDrift";
}

const JOINT_ENTRIES = Object.entries(LANDMARK_INDEX) as [JointName, number][];

/**
 * MediaPipe PoseLandmarker を使った骨格検出クラス。
 * 切り抜き位置が毎コマ動くため、runningMode: "IMAGE", numPoses: 1 で使う（設計書 4.3）。
 */
export class PoseDetector {
  private landmarker: PoseLandmarker | null = null;
  private loadedVariant: PoseModelVariant | null = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private delegateUsed: "GPU" | "CPU" = "GPU";

  constructor() {
    this.canvas = document.createElement("canvas");
    const ctx = this.canvas.getContext("2d", { willReadFrequently: false });
    if (!ctx) {
      throw new Error("2Dキャンバスの初期化に失敗しました");
    }
    this.ctx = ctx;
  }

  get delegate(): "GPU" | "CPU" {
    return this.delegateUsed;
  }

  /**
   * MediaPipe の WASM と指定モデル（full / heavy）を読み込む。
   * GPU で失敗した場合は CPU に自動で切り替える。
   */
  async init(variant: PoseModelVariant = "full"): Promise<void> {
    if (this.landmarker && this.loadedVariant === variant) return;

    if (this.landmarker) {
      this.landmarker.close();
      this.landmarker = null;
      this.loadedVariant = null;
    }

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
  detectInCrop(video: HTMLVideoElement, crop: Rect): DetectionOutcome {
    if (!this.landmarker) {
      throw new Error("PoseDetector が初期化されていません");
    }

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

    this.ctx.drawImage(
      video,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      scaled.width,
      scaled.height
    );

    const result = this.landmarker.detect(this.canvas);
    const pose = result.landmarks[0];
    if (!pose || pose.length === 0) {
      return {
        landmarks: null,
        hasAllRequiredJoints: false,
        rejectReason: "notDetected",
      };
    }

    // 4.4 の8部位を抽出し、4.5 (1) visibility < 0.5 は null にする
    const body = {} as BodyLandmarks;
    for (const [joint, idx] of JOINT_ENTRIES) {
      const lm = pose[idx];
      const vis = lm?.visibility ?? 0;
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

    // 4.3 (5) 腰の中心が中央から胴の長さ以上ずれていたら別人判定として null にする
    if (isHipDriftExceeded(crop, body)) {
      return {
        landmarks: null,
        hasAllRequiredJoints: false,
        rejectReason: "hipDrift",
      };
    }

    return {
      landmarks: body,
      hasAllRequiredJoints: hasAllRequiredJoints(body),
    };
  }

  close(): void {
    this.landmarker?.close();
    this.landmarker = null;
  }
}
