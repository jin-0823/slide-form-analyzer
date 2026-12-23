import { CONFIG } from "../config";
import type {
  BodyLandmarks,
  FpsOption,
  JointName,
  LandmarkPoint,
  PoseFrame,
} from "../types";

const ALL_JOINTS: JointName[] = [
  "leftShoulder",
  "rightShoulder",
  "leftHip",
  "rightHip",
  "leftKnee",
  "rightKnee",
  "leftAnkle",
  "rightAnkle",
];

/**
 * 数値配列の中央値を返す。空配列は null。
 */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 4.5 (2) 0.1秒以下の欠けは前後を直線で結んで補う。それより長ければ null のままにする。
 * 先頭・末尾の null（片側にしか有効値がない区間）は補わない。
 */
export function interpolateShortGaps(
  series: (number | null)[],
  fps: FpsOption,
  maxGapSec: number = CONFIG.MAX_GAP_INTERPOLATE_SEC
): (number | null)[] {
  const out = [...series];
  const maxGapFrames = Math.floor(maxGapSec * fps + 1e-9);
  const n = out.length;

  let i = 0;
  while (i < n) {
    if (out[i] !== null) {
      i++;
      continue;
    }
    const gapStart = i;
    while (i < n && out[i] === null) {
      i++;
    }
    const gapEnd = i - 1;
    const gapLen = gapEnd - gapStart + 1;

    const prevIdx = gapStart - 1;
    const nextIdx = gapEnd + 1;
    if (
      gapLen <= maxGapFrames &&
      prevIdx >= 0 &&
      nextIdx < n &&
      out[prevIdx] !== null &&
      out[nextIdx] !== null
    ) {
      const startVal = out[prevIdx]!;
      const endVal = out[nextIdx]!;
      const span = nextIdx - prevIdx;
      for (let k = gapStart; k <= gapEnd; k++) {
        const ratio = (k - prevIdx) / span;
        out[k] = startVal + (endVal - startVal) * ratio;
      }
    }
  }

  return out;
}

/**
 * 連続する非 null 区間ごとに、中央値フィルタまたは移動平均フィルタを適用する。
 * null をまたいで計算しない（設計書 4.5 (3)）。
 */
function applyWindowFilterNoCrossNull(
  series: (number | null)[],
  windowSize: number,
  mode: "median" | "mean"
): (number | null)[] {
  const n = series.length;
  const out: (number | null)[] = new Array(n).fill(null);
  const radius = Math.floor(windowSize / 2);

  let i = 0;
  while (i < n) {
    if (series[i] === null) {
      i++;
      continue;
    }
    const segStart = i;
    while (i < n && series[i] !== null) {
      i++;
    }
    const segEnd = i - 1;

    for (let idx = segStart; idx <= segEnd; idx++) {
      const wStart = Math.max(segStart, idx - radius);
      const wEnd = Math.min(segEnd, idx + radius);
      const bucket: number[] = [];
      for (let k = wStart; k <= wEnd; k++) {
        bucket.push(series[k]!);
      }
      if (mode === "median") {
        out[idx] = median(bucket);
      } else {
        const sum = bucket.reduce((acc, v) => acc + v, 0);
        out[idx] = sum / bucket.length;
      }
    }
  }

  return out;
}

/**
 * 4.5 (2)〜(3) 1本の時系列データに対して
 * 0.1秒以下の欠けを直線補間 → 中央値フィルタ → 移動平均フィルタ を適用する。
 */
export function smoothNumberSeries(
  series: (number | null)[],
  fps: FpsOption
): (number | null)[] {
  const interpolated = interpolateShortGaps(series, fps);
  const windowSize =
    fps === 15 ? CONFIG.SMOOTH_WINDOW_15FPS : CONFIG.SMOOTH_WINDOW_30FPS;
  const med = applyWindowFilterNoCrossNull(interpolated, windowSize, "median");
  return applyWindowFilterNoCrossNull(med, windowSize, "mean");
}

/**
 * 4.5 (1)〜(3) 全コマの骨格データに欠損フィルタ・短区間補間・平滑化を適用する。
 */
export function cleanAndSmoothPoseFrames(
  frames: PoseFrame[],
  fps: FpsOption
): PoseFrame[] {
  const n = frames.length;
  if (n === 0) return [];

  // 関節ごとの x, y, visibility 時系列を抽出（4.5 (1) visibility < 0.5 は null）
  const jointSmoothed = {} as Record<
    JointName,
    { x: (number | null)[]; y: (number | null)[]; vis: (number | null)[] }
  >;

  for (const joint of ALL_JOINTS) {
    const xs: (number | null)[] = new Array(n).fill(null);
    const ys: (number | null)[] = new Array(n).fill(null);
    const vs: (number | null)[] = new Array(n).fill(null);

    for (let i = 0; i < n; i++) {
      const pt = frames[i].landmarks?.[joint] ?? null;
      if (pt && pt.visibility >= CONFIG.MIN_VISIBILITY) {
        xs[i] = pt.x;
        ys[i] = pt.y;
        vs[i] = pt.visibility;
      }
    }

    jointSmoothed[joint] = {
      x: smoothNumberSeries(xs, fps),
      y: smoothNumberSeries(ys, fps),
      vis: interpolateShortGaps(vs, fps),
    };
  }

  return frames.map((frame, i) => {
    const body = {} as BodyLandmarks;
    let anyPresent = false;
    let allPresent = true;

    for (const joint of ALL_JOINTS) {
      const sx = jointSmoothed[joint].x[i];
      const sy = jointSmoothed[joint].y[i];
      const sv = jointSmoothed[joint].vis[i];
      if (sx !== null && sy !== null) {
        const pt: LandmarkPoint = {
          x: sx,
          y: sy,
          visibility: sv ?? CONFIG.MIN_VISIBILITY,
        };
        body[joint] = pt;
        anyPresent = true;
      } else {
        body[joint] = null;
        allPresent = false;
      }
    }

    return {
      ...frame,
      landmarks: anyPresent ? body : null,
      hasAllRequiredJoints: allPresent,
    };
  });
}

/**
 * 5.3 指定した時間範囲（startSec〜endSec）の骨格データの左右を入れ替える。
 */
export function swapLeftRightInRange(
  frames: PoseFrame[],
  startSec: number,
  endSec: number
): PoseFrame[] {
  const s = Math.min(startSec, endSec);
  const e = Math.max(startSec, endSec);

  return frames.map((frame) => {
    if (!frame.landmarks || frame.t < s - 1e-6 || frame.t > e + 1e-6) {
      return frame;
    }
    const lm = frame.landmarks;
    const swapped: BodyLandmarks = {
      leftShoulder: lm.rightShoulder ? { ...lm.rightShoulder } : null,
      rightShoulder: lm.leftShoulder ? { ...lm.leftShoulder } : null,
      leftHip: lm.rightHip ? { ...lm.rightHip } : null,
      rightHip: lm.leftHip ? { ...lm.leftHip } : null,
      leftKnee: lm.rightKnee ? { ...lm.rightKnee } : null,
      rightKnee: lm.leftKnee ? { ...lm.leftKnee } : null,
      leftAnkle: lm.rightAnkle ? { ...lm.rightAnkle } : null,
      rightAnkle: lm.leftAnkle ? { ...lm.leftAnkle } : null,
    };
    return {
      ...frame,
      landmarks: swapped,
    };
  });
}
