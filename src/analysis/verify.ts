import { CONFIG } from "../config";
import type { BodyLandmarks, JointName, Rect } from "../types";

export type FrameReviewLabel = "ok" | "shifted" | "swapped";

export const ALL_JOINT_NAMES: JointName[] = [
  "leftShoulder",
  "rightShoulder",
  "leftHip",
  "rightHip",
  "leftKnee",
  "rightKnee",
  "leftAnkle",
  "rightAnkle",
];

export interface ModelSampleResult {
  t: number;
  cropRect: Rect;
  landmarks: BodyLandmarks | null;
  hasAllRequiredJoints: boolean;
  rawScores: Record<JointName, number | null>;
}

export interface ModelVerificationSummary {
  modelName: string;
  dtype: string;
  backend: string;
  totalSamples: number;
  reviewedCount: number;
  okRatio: number | null;
  shiftedRatio: number | null;
  swappedRatio: number | null;
  detectionRate: number;
  elapsedMs: number;
  msPerFrame: number;
  jointScoreMeans: Record<JointName, number | null>;
}

/**
 * 分析した範囲の全コマ数から、等間隔で最大 count コマ（既定20コマ）のインデックスを選ぶ。
 */
export function pickEvenlySpacedIndices(
  totalFrames: number,
  count = 20
): number[] {
  if (totalFrames <= 0 || count <= 0) return [];
  if (totalFrames <= count) {
    return Array.from({ length: totalFrames }, (_, i) => i);
  }
  if (count === 1) return [0];

  const indices: number[] = [];
  for (let i = 0; i < count; i++) {
    indices.push(Math.round((i * (totalFrames - 1)) / (count - 1)));
  }
  return indices;
}

/**
 * 元動画ピクセル座標の骨格を、滑走者拡大キャンバス（cropRect を canvasW×canvasH に描画）座標へ変換する。
 */
export function transformLandmarksToCropCanvas(
  landmarks: BodyLandmarks | null,
  crop: Rect,
  canvasW: number,
  canvasH: number
): BodyLandmarks | null {
  if (!landmarks || crop.width <= 0 || crop.height <= 0) return null;
  const scaleX = canvasW / crop.width;
  const scaleY = canvasH / crop.height;
  const out = {} as BodyLandmarks;

  for (const joint of ALL_JOINT_NAMES) {
    const pt = landmarks[joint];
    if (!pt) {
      out[joint] = null;
    } else {
      out[joint] = {
        x: (pt.x - crop.x) * scaleX,
        y: (pt.y - crop.y) * scaleY,
        visibility: pt.visibility,
      };
    }
  }
  return out;
}

/**
 * 骨格の正しさ確認画面のモデル別集計表データを計算する純粋関数。
 */
export function summarizeModelVerification(
  samples: ModelSampleResult[],
  reviews: (FrameReviewLabel | null)[],
  meta: {
    modelName: string;
    dtype: string;
    backend: string;
    elapsedMs: number;
  }
): ModelVerificationSummary {
  const totalSamples = samples.length;
  let okCount = 0;
  let shiftedCount = 0;
  let swappedCount = 0;
  let reviewedCount = 0;

  for (let i = 0; i < totalSamples; i++) {
    const r = reviews[i] ?? null;
    if (!r) continue;
    reviewedCount++;
    if (r === "ok") okCount++;
    else if (r === "shifted") shiftedCount++;
    else if (r === "swapped") swappedCount++;
  }

  const detectedCount = samples.filter((s) => s.hasAllRequiredJoints).length;
  const detectionRate = totalSamples > 0 ? detectedCount / totalSamples : 0;
  const msPerFrame = totalSamples > 0 ? meta.elapsedMs / totalSamples : 0;

  const jointScoreMeans = {} as Record<JointName, number | null>;
  for (const joint of ALL_JOINT_NAMES) {
    let sum = 0;
    let cnt = 0;
    for (const s of samples) {
      const score = s.rawScores[joint];
      if (score !== null && Number.isFinite(score)) {
        sum += score;
        cnt++;
      }
    }
    jointScoreMeans[joint] = cnt > 0 ? sum / cnt : null;
  }

  return {
    modelName: meta.modelName,
    dtype: meta.dtype,
    backend: meta.backend,
    totalSamples,
    reviewedCount,
    okRatio: reviewedCount > 0 ? okCount / reviewedCount : null,
    shiftedRatio: reviewedCount > 0 ? shiftedCount / reviewedCount : null,
    swappedRatio: reviewedCount > 0 ? swappedCount / reviewedCount : null,
    detectionRate,
    elapsedMs: meta.elapsedMs,
    msPerFrame,
    jointScoreMeans,
  };
}

/**
 * 2章 スマホ用軽量モデル比較：
 * fp32 を基準とし、対象モデル（fp16 / q4f16）の8点の位置の差を
 * 各コマの胴の長さで割った値の平均を求める。平均3%以内【仮】なら合格。
 */
export function computeMeanPositionDiffVsRef(
  refSamples: ModelSampleResult[],
  targetSamples: ModelSampleResult[]
): {
  meanDiffRatio: number | null;
  comparedJoints: number;
  withinThreshold: boolean;
} {
  const n = Math.min(refSamples.length, targetSamples.length);
  let sumRatio = 0;
  let comparedJoints = 0;

  for (let i = 0; i < n; i++) {
    const refLm = refSamples[i].landmarks;
    const tgtLm = targetSamples[i].landmarks;
    if (
      !refLm ||
      !tgtLm ||
      !refLm.leftShoulder ||
      !refLm.rightShoulder ||
      !refLm.leftHip ||
      !refLm.rightHip
    ) {
      continue;
    }
    const shX = (refLm.leftShoulder.x + refLm.rightShoulder.x) / 2;
    const shY = (refLm.leftShoulder.y + refLm.rightShoulder.y) / 2;
    const hipX = (refLm.leftHip.x + refLm.rightHip.x) / 2;
    const hipY = (refLm.leftHip.y + refLm.rightHip.y) / 2;
    const torso = Math.hypot(shX - hipX, shY - hipY);
    if (torso <= 1e-6) continue;

    for (const joint of ALL_JOINT_NAMES) {
      const rp = refLm[joint];
      const tp = tgtLm[joint];
      if (!rp || !tp) continue;
      sumRatio += Math.hypot(tp.x - rp.x, tp.y - rp.y) / torso;
      comparedJoints++;
    }
  }

  if (comparedJoints === 0) {
    return {
      meanDiffRatio: null,
      comparedJoints: 0,
      withinThreshold: false,
    };
  }

  const meanDiffRatio = sumRatio / comparedJoints;
  return {
    meanDiffRatio,
    comparedJoints,
    withinThreshold:
      meanDiffRatio <= CONFIG.MOBILE_DTYPE_MAX_DIFF_RATIO + 1e-9,
  };
}
