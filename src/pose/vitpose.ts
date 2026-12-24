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
  Rect,
} from "../types";
import {
  evaluateStrangerCheck,
  hasAllRequiredJoints,
  type StrangerCheckContext,
} from "./crop";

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

export interface WebGpuCapabilities {
  hasWebGpu: boolean;
  hasShaderF16: boolean;
}

/**
 * 端末の WebGPU および shader-f16（q4f16 / fp16 の WebGPU 実行に必要）の対応状況を調べる。
 */
export async function inspectWebGpuCapabilities(): Promise<WebGpuCapabilities> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {
    return { hasWebGpu: false, hasShaderF16: false };
  }
  try {
    const gpu = (navigator as unknown as {
      gpu?: {
        requestAdapter?: () => Promise<{
          features?: { has?: (name: string) => boolean };
        } | null>;
      };
    }).gpu;
    const adapter = await gpu?.requestAdapter?.();
    if (!adapter) {
      return { hasWebGpu: false, hasShaderF16: false };
    }
    const hasShaderF16 = Boolean(adapter.features?.has?.("shader-f16"));
    return { hasWebGpu: true, hasShaderF16 };
  } catch {
    return { hasWebGpu: false, hasShaderF16: false };
  }
}

/**
 * Hugging Face の ViTPose（onnx-community/vitpose-base-simple）を
 * ブラウザ内（WebGPU 優先、shader-f16 非対応や失敗時は WASM）で実行する検出器。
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

    const caps = await inspectWebGpuCapabilities();
    const needsF16 = dtype === "q4f16" || dtype === "fp16";
    const canTryWebGpu = caps.hasWebGpu && (!needsF16 || caps.hasShaderF16);

    let webGpuErrMsg = "";
    if (canTryWebGpu) {
      try {
        this.model = await AutoModel.from_pretrained(VITPOSE_MODEL_ID, {
          device: "webgpu",
          dtype,
          progress_callback: progressCallback,
        });
        this.deviceUsed = "WebGPU";
        this.dtypeUsed = dtype;
        return;
      } catch (err) {
        webGpuErrMsg = err instanceof Error ? err.message : String(err);
      }
    }

    // WebGPU が使えない（または shader-f16 非対応・初期化失敗）場合は同じ dtype のまま WASM を試す
    try {
      this.model = await AutoModel.from_pretrained(VITPOSE_MODEL_ID, {
        device: "wasm",
        dtype,
        progress_callback: progressCallback,
      });
      this.deviceUsed = "WASM";
      this.dtypeUsed = dtype;
    } catch (wasmErr) {
      // 黙って別モデルや別 dtype に切り替えず、失敗理由と端末情報を明示する
      const wasmMsg = wasmErr instanceof Error ? wasmErr.message : String(wasmErr);
      const envInfo = `端末情報: WebGPU=${caps.hasWebGpu ? "あり" : "なし"} / shader-f16=${
        caps.hasShaderF16 ? "あり" : "なし"
      } / 指定dtype=${dtype}`;
      const detail = webGpuErrMsg
        ? `WebGPU失敗(${webGpuErrMsg}) → WASM失敗(${wasmMsg})`
        : `WASM失敗(${wasmMsg})`;
      throw new Error(`ViTPose (${dtype}) の読み込みに失敗しました。${detail}（${envInfo}）`);
    }
  }

  async detectCanvas(
    canvas: HTMLCanvasElement,
    crop: Rect,
    strangerCtx?: StrangerCheckContext | null,
    skipStrangerCheck = false
  ): Promise<{
    landmarks: BodyLandmarks | null;
    hasAllRequiredJoints: boolean;
    rawScores: Record<JointName, number | null>;
    keptAsShake?: boolean;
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

    // 4.3 (6) 位置だけで別人と決めず、胴の長さ比・ずれ上限・姿勢差で判定する
    if (!skipStrangerCheck) {
      const stranger = evaluateStrangerCheck(crop, body, strangerCtx);
      if (stranger.isStranger) {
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
        keptAsShake: stranger.keptAsShake,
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
