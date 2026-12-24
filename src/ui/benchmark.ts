import {
  AutoImageProcessor,
  AutoModel,
  env,
  RawImage,
  Tensor,
} from "@huggingface/transformers";
import { FilesetResolver, PoseLandmarker } from "@mediapipe/tasks-vision";
import { LANDMARK_INDEX } from "../config";
import { mapCropNormalizedToVideoPixel } from "../pose/crop";
import {
  COCO_LANDMARK_INDEX,
  decodeVitPoseHeatmapData,
  inspectWebGpuCapabilities,
} from "../pose/vitpose";
import type { BodyLandmarks, JointName, Rect } from "../types";

export interface BenchmarkItem {
  id: string;
  label: string;
  kind: "vitpose-base" | "vitpose-plus-small" | "mediapipe-heavy";
  modelId: string;
  dtype: "q4f16" | "fp32" | "int8" | "float16";
  device: "webgpu" | "wasm" | "mediapipe";
  estimatedMb: number;
  /** vitpose-plus 用の dataset_index。公式仕様で 0 = MS COCO（人の全身17点） */
  datasetIndex?: number;
}

export const BENCHMARK_ITEMS: readonly BenchmarkItem[] = [
  {
    id: "vitpose-base-q4f16-webgpu",
    label: "vitpose-base-simple (q4f16 / WebGPU)",
    kind: "vitpose-base",
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "q4f16",
    device: "webgpu",
    estimatedMb: 50,
  },
  {
    id: "vitpose-base-fp32-webgpu",
    label: "vitpose-base-simple (fp32 / WebGPU)",
    kind: "vitpose-base",
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "fp32",
    device: "webgpu",
    estimatedMb: 344,
  },
  {
    id: "vitpose-base-int8-wasm",
    label: "vitpose-base-simple (int8 / WASM)",
    kind: "vitpose-base",
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "int8",
    device: "wasm",
    estimatedMb: 88,
  },
  {
    id: "vitpose-plus-small-fp32-webgpu",
    label: "vitpose-plus-small-ONNX (fp32 / WebGPU)",
    kind: "vitpose-plus-small",
    modelId: "onnx-community/vitpose-plus-small-ONNX",
    dtype: "fp32",
    device: "webgpu",
    estimatedMb: 133,
    datasetIndex: 0,
  },
  {
    id: "vitpose-plus-small-int8-wasm",
    label: "vitpose-plus-small-ONNX (int8 / WASM)",
    kind: "vitpose-plus-small",
    modelId: "onnx-community/vitpose-plus-small-ONNX",
    dtype: "int8",
    device: "wasm",
    estimatedMb: 42,
    datasetIndex: 0,
  },
  {
    id: "mediapipe-heavy",
    label: "MediaPipe Heavy",
    kind: "mediapipe-heavy",
    modelId: "pose_landmarker_heavy.task",
    dtype: "float16",
    device: "mediapipe",
    estimatedMb: 30,
  },
] as const;

export interface DeviceBenchInfo {
  hasWebGpu: boolean;
  hasShaderF16: boolean;
  gpuName: string;
  cpuThreads: number | null;
  crossOriginIsolated: boolean;
}

export interface BenchmarkRowResult {
  itemId: string;
  label: string;
  estimatedMb: number;
  loadMs: number | null;
  firstRunMs: number | null;
  avg2to4Ms: number | null;
  coordsText: string;
  error: string | null;
}

const JOINT_LABELS: [JointName, string][] = [
  ["leftShoulder", "左肩"],
  ["rightShoulder", "右肩"],
  ["leftHip", "左腰"],
  ["rightHip", "右腰"],
  ["leftKnee", "左膝"],
  ["rightKnee", "右膝"],
  ["leftAnkle", "左足首"],
  ["rightAnkle", "右足首"],
];

export function formatEightJointCoords(lm: BodyLandmarks | null): string {
  if (!lm) return "未検出";
  return JOINT_LABELS.map(([key, ja]) => {
    const pt = lm[key];
    if (!pt) return `${ja}:null`;
    return `${ja}(${Math.round(pt.x)},${Math.round(pt.y)})`;
  }).join(" ");
}

export function calcTotalEstimatedMb(selectedIds: readonly string[]): number {
  const set = new Set(selectedIds);
  let total = 0;
  for (const item of BENCHMARK_ITEMS) {
    if (set.has(item.id)) total += item.estimatedMb;
  }
  return total;
}

/**
 * 通常の分析で、最初の3コマの平均が3秒を超えたか判定する純粋関数。
 */
export function evaluateSlowAnalysisWarning(
  first3DurationsMs: readonly number[],
  totalFrames: number,
  thresholdMs = 3000
): {
  shouldWarn: boolean;
  avgSec: number;
  estimatedMinutes: number;
} {
  if (first3DurationsMs.length < 3 || totalFrames <= 3) {
    return { shouldWarn: false, avgSec: 0, estimatedMinutes: 0 };
  }
  const avgMs =
    (first3DurationsMs[0] + first3DurationsMs[1] + first3DurationsMs[2]) / 3;
  const avgSec = avgMs / 1000;
  if (avgMs <= thresholdMs) {
    return { shouldWarn: false, avgSec, estimatedMinutes: 0 };
  }
  const remainingSec = avgSec * (totalFrames - 3);
  const estimatedMinutes = Math.max(1, Math.round(remainingSec / 60));
  return { shouldWarn: true, avgSec, estimatedMinutes };
}

function getWebGlGpuName(): string {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    if (!gl) return "";
    const webgl = gl as WebGLRenderingContext;
    const ext = webgl.getExtension("WEBGL_debug_renderer_info");
    if (ext) {
      const renderer = webgl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (typeof renderer === "string" && renderer.trim()) {
        return renderer.trim();
      }
    }
    const fallback = webgl.getParameter(webgl.RENDERER);
    return typeof fallback === "string" ? fallback.trim() : "";
  } catch {
    return "";
  }
}

export async function collectDeviceBenchInfo(): Promise<DeviceBenchInfo> {
  const caps = await inspectWebGpuCapabilities();
  let gpuName = "";

  if (caps.hasWebGpu && typeof navigator !== "undefined" && "gpu" in navigator) {
    try {
      const gpu = (navigator as unknown as {
        gpu?: {
          requestAdapter?: () => Promise<{
            info?: {
              vendor?: string;
              architecture?: string;
              device?: string;
              description?: string;
            };
            requestAdapterInfo?: () => Promise<{
              vendor?: string;
              architecture?: string;
              device?: string;
              description?: string;
            }>;
          } | null>;
        };
      }).gpu;
      const adapter = await gpu?.requestAdapter?.();
      const info =
        adapter?.info ?? (await adapter?.requestAdapterInfo?.().catch(() => undefined));
      if (info) {
        const parts = [
          info.description,
          info.vendor,
          info.architecture,
          info.device,
        ].filter((v): v is string => Boolean(v && v.trim()));
        if (parts.length > 0) {
          gpuName = Array.from(new Set(parts)).join(" / ");
        }
      }
    } catch {
      // WebGL へフォールバック
    }
  }

  if (!gpuName) {
    gpuName = getWebGlGpuName() || "取得不可";
  }

  const cpuThreads =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number"
      ? navigator.hardwareConcurrency
      : null;

  const coi =
    typeof globalThis !== "undefined" &&
    typeof (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ===
      "boolean"
      ? Boolean(
          (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
        )
      : false;

  return {
    hasWebGpu: caps.hasWebGpu,
    hasShaderF16: caps.hasShaderF16,
    gpuName,
    cpuThreads,
    crossOriginIsolated: coi,
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}が${Math.round(timeoutMs / 1000)}秒を超えたため中止しました`));
    }, timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}秒`;
  return `${Math.round(ms)}ms`;
}

export function formatBenchmarkCopyText(
  info: DeviceBenchInfo,
  rows: readonly BenchmarkRowResult[]
): string {
  const lines: string[] = [
    "【端末情報】",
    `WebGPU: ${info.hasWebGpu ? "あり" : "なし"}`,
    `shader-f16: ${info.hasShaderF16 ? "あり" : "なし"}`,
    `GPU: ${info.gpuName}`,
    `CPUスレッド数: ${info.cpuThreads ?? "不明"}`,
    `crossOriginIsolated: ${info.crossOriginIsolated}`,
    "",
    "【測定結果（1コマ・60秒上限）】",
    "| モデル | 容量 | 読み込み | 1回目 | 2〜4回目平均 | 8点の座標 | エラー |",
    "|---|---|---|---|---|---|---|",
  ];

  for (const r of rows) {
    lines.push(
      `| ${r.label} | 約${r.estimatedMb}MB | ${formatMs(r.loadMs)} | ${formatMs(
        r.firstRunMs
      )} | ${formatMs(r.avg2to4Ms)} | ${r.coordsText || "-"} | ${r.error ?? "-"} |`
    );
  }
  return lines.join("\n");
}

const COCO_ENTRIES = Object.entries(COCO_LANDMARK_INDEX) as [
  JointName,
  number,
][];
const MP_ENTRIES = Object.entries(LANDMARK_INDEX) as [JointName, number][];

export async function runSingleBenchmarkItem(params: {
  item: BenchmarkItem;
  cropCanvas: HTMLCanvasElement;
  cropRect: Rect;
  deviceInfo: DeviceBenchInfo;
  timeoutMs?: number;
  onStatus?: (msg: string) => void;
}): Promise<BenchmarkRowResult> {
  const { item, cropCanvas, cropRect, deviceInfo, onStatus } = params;
  const timeoutMs = params.timeoutMs ?? 60_000;

  const baseRow: BenchmarkRowResult = {
    itemId: item.id,
    label: item.label,
    estimatedMb: item.estimatedMb,
    loadMs: null,
    firstRunMs: null,
    avg2to4Ms: null,
    coordsText: "-",
    error: null,
  };

  if (item.device === "webgpu") {
    if (!deviceInfo.hasWebGpu) {
      return { ...baseRow, error: "WebGPU非対応のためスキップ" };
    }
    if (item.dtype === "q4f16" && !deviceInfo.hasShaderF16) {
      return { ...baseRow, error: "shader-f16非対応のためスキップ" };
    }
  }

  if (item.kind === "mediapipe-heavy") {
    let landmarker: PoseLandmarker | null = null;
    try {
      onStatus?.(`${item.label} を読み込み中…`);
      const loadStart = performance.now();
      const baseUrl = import.meta.env.BASE_URL;
      const vision = await withTimeout(
        FilesetResolver.forVisionTasks(`${baseUrl}wasm`),
        timeoutMs,
        "読み込み"
      );
      const modelAssetPath = `${baseUrl}models/pose_landmarker_heavy.task`;
      try {
        landmarker = await withTimeout(
          PoseLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath, delegate: "GPU" },
            runningMode: "IMAGE",
            numPoses: 1,
          }),
          timeoutMs,
          "読み込み"
        );
      } catch {
        landmarker = await withTimeout(
          PoseLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath, delegate: "CPU" },
            runningMode: "IMAGE",
            numPoses: 1,
          }),
          timeoutMs,
          "読み込み"
        );
      }
      const loadMs = performance.now() - loadStart;

      const runOnce = () => {
        const res = landmarker!.detect(cropCanvas);
        const pose = res.landmarks?.[0];
        if (!pose) return null;
        const lm = {} as BodyLandmarks;
        for (const [joint, idx] of MP_ENTRIES) {
          const p = pose[idx];
          if (!p) {
            lm[joint] = null;
            continue;
          }
          const mapped = mapCropNormalizedToVideoPixel(p.x, p.y, cropRect);
          lm[joint] = {
            x: mapped.x,
            y: mapped.y,
            visibility: p.visibility ?? 0,
          };
        }
        return lm;
      };

      onStatus?.(`${item.label} の1回目を計測中…`);
      const t1 = performance.now();
      const lm = runOnce();
      const firstRunMs = performance.now() - t1;
      if (firstRunMs > timeoutMs) {
        return {
          ...baseRow,
          loadMs,
          firstRunMs,
          coordsText: formatEightJointCoords(lm),
          error: "1回目が60秒を超えたため2〜4回目をスキップ",
        };
      }

      onStatus?.(`${item.label} の2〜4回目を計測中…`);
      const t2 = performance.now();
      for (let k = 0; k < 3; k++) {
        runOnce();
        if (performance.now() - t2 > timeoutMs) {
          return {
            ...baseRow,
            loadMs,
            firstRunMs,
            coordsText: formatEightJointCoords(lm),
            error: "2〜4回目が60秒を超えたため中止",
          };
        }
      }
      const avg2to4Ms = (performance.now() - t2) / 3;
      return {
        ...baseRow,
        loadMs,
        firstRunMs,
        avg2to4Ms,
        coordsText: formatEightJointCoords(lm),
      };
    } catch (err) {
      return {
        ...baseRow,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      landmarker?.close();
    }
  }

  // ViTPose (vitpose-base-simple / vitpose-plus-small-ONNX)
  let model: Awaited<ReturnType<typeof AutoModel.from_pretrained>> | null = null;
  try {
    env.useBrowserCache = true;
    onStatus?.(`${item.label} を読み込み中…`);
    const loadStart = performance.now();
    const processor = await withTimeout(
      AutoImageProcessor.from_pretrained(item.modelId),
      timeoutMs,
      "設定読み込み"
    );
    model = await withTimeout(
      AutoModel.from_pretrained(item.modelId, {
        device: item.device as "webgpu" | "wasm",
        dtype: item.dtype as "q4f16" | "fp32" | "int8",
      }),
      timeoutMs,
      "モデル読み込み"
    );
    const loadMs = performance.now() - loadStart;

    const rawImage = RawImage.fromCanvas(cropCanvas);
    const inputs = await processor(rawImage);
    const modelInputs =
      item.datasetIndex !== undefined
        ? {
            ...inputs,
            dataset_index: new Tensor(
              "int64",
              BigInt64Array.from([BigInt(item.datasetIndex)]),
              [1]
            ),
          }
        : inputs;

    const runInfer = async (): Promise<BodyLandmarks> => {
      const outputs = (await model!(modelInputs)) as { heatmaps: Tensor };
      const hm = outputs.heatmaps;
      const kps = decodeVitPoseHeatmapData(
        hm.data as ArrayLike<number>,
        hm.dims,
        cropRect
      );
      const lm = {} as BodyLandmarks;
      for (const [joint, cocoIdx] of COCO_ENTRIES) {
        const kp = kps[cocoIdx];
        lm[joint] = kp ? { x: kp.x, y: kp.y, visibility: kp.score } : null;
      }
      return lm;
    };

    onStatus?.(`${item.label} の1回目を計測中…`);
    const t1 = performance.now();
    const lm = await withTimeout(runInfer(), timeoutMs, "1回目の推論");
    const firstRunMs = performance.now() - t1;

    onStatus?.(`${item.label} の2〜4回目を計測中…`);
    const times: number[] = [];
    const batchStart = performance.now();
    for (let k = 0; k < 3; k++) {
      const remain = timeoutMs - (performance.now() - batchStart);
      if (remain <= 0) {
        return {
          ...baseRow,
          loadMs,
          firstRunMs,
          coordsText: formatEightJointCoords(lm),
          error: "2〜4回目が60秒を超えたため中止",
        };
      }
      const s = performance.now();
      await withTimeout(runInfer(), remain, `推論(${k + 2}回目)`);
      times.push(performance.now() - s);
    }
    const avg2to4Ms = times.reduce((a, b) => a + b, 0) / times.length;

    return {
      ...baseRow,
      loadMs,
      firstRunMs,
      avg2to4Ms,
      coordsText: formatEightJointCoords(lm),
    };
  } catch (err) {
    return {
      ...baseRow,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      await (model as { dispose?: () => Promise<void> } | null)?.dispose?.();
    } catch {
      // 無視
    }
  }
}
