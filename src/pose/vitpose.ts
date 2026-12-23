import {
  AutoImageProcessor,
  AutoModel,
  env,
  RawImage,
  type ImageProcessor,
  type PreTrainedModel,
  type Tensor,
} from "@huggingface/transformers";
import { CONFIG } from "../config";
import type {
  BodyLandmarks,
  JointName,
  LandmarkPoint,
  Point2D,
  Rect,
} from "../types";
import { hasAllRequiredJoints, isHipDriftExceeded } from "./crop";

/**
 * COCO 17点のランドマーク番号（ViTPose の出力順）
 */
export const COCO_LANDMARK_INDEX: Record<JointName, number> = {
  leftShoulder: 5,
  rightShoulder: 6,
  leftHip: 11,
  rightHip: 12,
  leftKnee: 13,
  rightKnee: 14,
  leftAnkle: 15,
  rightAnkle: 16,
};

const COCO_JOINT_ENTRIES = Object.entries(COCO_LANDMARK_INDEX) as [
  JointName,
  number,
][];

export const VITPOSE_MODEL_ID = "onnx-community/vitpose-base-simple";
export type VitPoseDtype = "fp32" | "fp16" | "q4f16";

export interface HeatmapDecodedKeypoint {
  x: number;
  y: number;
  score: number;
}

/**
 * ViTPose のヒートマップ [1, C, H, W] から、各関節のピーク位置（サブピクセル補正付き）と
 * スコアを算出し、元動画のピクセル座標へ戻す純粋関数。
 */
export function decodeVitPoseHeatmapData(
  data: ArrayLike<number>,
  dims: readonly number[],
  crop: Rect
): HeatmapDecodedKeypoint[] {
  const numClasses = dims[1];
  const height = dims[2];
  const width = dims[3];
  const planeSize = height * width;
  const keypoints: HeatmapDecodedKeypoint[] = [];

  for (let c = 0; c < numClasses; c++) {
    const offset = c * planeSize;
    let maxVal = -Infinity;
    let maxX = 0;
    let maxY = 0;

    for (let y = 0; y < height; y++) {
      const rowOffset = offset + y * width;
      for (let x = 0; x < width; x++) {
        const v = data[rowOffset + x];
        if (v > maxVal) {
          maxVal = v;
          maxX = x;
          maxY = y;
        }
      }
    }

    // 標準的な ViTPose / MMPose の 0.25px サブピクセル補正
    let px = maxX;
    let py = maxY;
    if (maxX > 0 && maxX < width - 1) {
      const right = data[offset + maxY * width + (maxX + 1)];
      const left = data[offset + maxY * width + (maxX - 1)];
      px += Math.sign(right - left) * 0.25;
    }
    if (maxY > 0 && maxY < height - 1) {
      const down = data[offset + (maxY + 1) * width + maxX];
      const up = data[offset + (maxY - 1) * width + maxX];
      py += Math.sign(down - up) * 0.25;
    }

    keypoints.push({
      x: crop.x + ((px + 0.5) / width) * crop.width,
      y: crop.y + ((py + 0.5) / height) * crop.height,
      score: maxVal,
    });
  }

  return keypoints;
}

/**
 * Hugging Face の ViTPose（onnx-community/vitpose-base-simple）を
 * ブラウザ内（WebGPU 優先、失敗時は WASM）で実行する検出器。
 */
export class VitPoseDetector {
  private model: PreTrainedModel | null = null;
  private processor: ImageProcessor | null = null;
  private deviceUsed: "WebGPU" | "WASM" = "WASM";
  private dtypeUsed: VitPoseDtype = CONFIG.VITPOSE_DTYPE;

  get backendLabel(): "WebGPU" | "WASM" {
    return this.deviceUsed;
  }

  get dtypeLabel(): VitPoseDtype {
    return this.dtypeUsed;
  }

  async init(
    onProgress?: (text: string) => void,
    dtype: VitPoseDtype = CONFIG.VITPOSE_DTYPE
  ): Promise<void> {
    if (this.model && this.processor && this.dtypeUsed === dtype) return;

    // 圏外利用のためブラウザの Cache Storage への保存を有効化
    env.useBrowserCache = true;
    this.model = null;

    const progressCallback = (info: {
      status?: string;
      file?: string;
      progress?: number;
    }) => {
      if (!onProgress) return;
      if (info.status === "progress" && typeof info.progress === "number") {
        onProgress(
          `Hugging Face から ViTPose (${dtype}) を読み込み中… ${Math.round(
            info.progress
          )}%`
        );
      } else if (info.status === "initiate" && info.file) {
        onProgress(`Hugging Face から ${info.file} (${dtype}) を取得しています…`);
      }
    };

    if (!this.processor) {
      onProgress?.("Hugging Face から ViTPose の設定を読み込んでいます…");
      this.processor = await AutoImageProcessor.from_pretrained(VITPOSE_MODEL_ID);
    }

    // WebGPU が使える PC では WebGPU を優先し、非対応環境は WASM にフォールバック
    const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
    if (hasWebGpu) {
      try {
        this.model = await AutoModel.from_pretrained(VITPOSE_MODEL_ID, {
          device: "webgpu",
          dtype,
          progress_callback: progressCallback,
        });
        this.deviceUsed = "WebGPU";
        this.dtypeUsed = dtype;
        return;
      } catch {
        // WebGPU 初期化に失敗した場合は WASM へフォールバック
      }
    }

    this.model = await AutoModel.from_pretrained(VITPOSE_MODEL_ID, {
      device: "wasm",
      dtype,
      progress_callback: progressCallback,
    });
    this.deviceUsed = "WASM";
    this.dtypeUsed = dtype;
  }

  async detectCanvas(
    canvas: HTMLCanvasElement,
    crop: Rect,
    prevHipCenter?: Point2D | null
  ): Promise<{
    landmarks: BodyLandmarks | null;
    hasAllRequiredJoints: boolean;
    rawScores: Record<JointName, number | null>;
    rejectReason?: "notDetected" | "hipDrift";
  }> {
    if (!this.model || !this.processor) {
      throw new Error("VitPoseDetector が初期化されていません");
    }

    const rawImage = RawImage.fromCanvas(canvas);
    const inputs = await this.processor(rawImage);
    const outputs = (await this.model(inputs)) as { heatmaps: Tensor };
    const heatmaps = outputs.heatmaps;

    const decoded = decodeVitPoseHeatmapData(
      heatmaps.data as Float32Array,
      heatmaps.dims,
      crop
    );

    const body = {} as BodyLandmarks;
    const rawScores = {} as Record<JointName, number | null>;
    let anyValid = false;
    for (const [joint, idx] of COCO_JOINT_ENTRIES) {
      const kp = decoded[idx];
      rawScores[joint] = kp && Number.isFinite(kp.score) ? kp.score : null;
      if (!kp || kp.score < CONFIG.MIN_VISIBILITY) {
        body[joint] = null;
      } else {
        const point: LandmarkPoint = {
          x: kp.x,
          y: kp.y,
          visibility: kp.score,
        };
        body[joint] = point;
        anyValid = true;
      }
    }

    if (!anyValid) {
      return {
        landmarks: null,
        hasAllRequiredJoints: false,
        rawScores,
        rejectReason: "notDetected",
      };
    }

    // 4.3 (6) 直前の腰の位置（初回・囲み直し直後は枠中央）から胴の長さ以上ずれていたら別人判定
    if (isHipDriftExceeded(crop, body, prevHipCenter)) {
      return {
        landmarks: null,
        hasAllRequiredJoints: false,
        rawScores,
        rejectReason: "hipDrift",
      };
    }

    return {
      landmarks: body,
      hasAllRequiredJoints: hasAllRequiredJoints(body),
      rawScores,
    };
  }

  close(): void {
    this.model = null;
    this.processor = null;
  }
}
