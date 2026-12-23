import { CONFIG } from "../config";
import type {
  JointName,
  MetricId,
  MetricSummary,
  PoseFrame,
  Side,
  ViewType,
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

export interface ViewMismatchReport {
  /** 選んだ向きと合わないコマの割合（0〜1）。真横または対象0コマなら null */
  ratio: number | null;
  mismatchCount: number;
  evaluatedCount: number;
  /** 30%を超えたら警告する */
  shouldWarn: boolean;
}

export interface SmallSubjectReport {
  /** 滑走者の高さが画面の 1/3 未満のコマの割合（0〜1）。対象0コマなら null */
  ratio: number | null;
  smallCount: number;
  evaluatedCount: number;
}

export interface VarianceRow {
  metric: MetricId;
  side: Side;
  /** 最大3回分の値 */
  values: (number | null)[];
  /** 有効値が2回以上あるときの（最大 − 最小）。不足時は null */
  spread: number | null;
  /** 意味のある差の半分 */
  halfThreshold: number;
  /** 最大 − 最小 が意味のある差の半分を超えたか */
  exceedsHalf: boolean;
}

/**
 * 向きの確認：
 * 正面なら左肩は画面の右側（leftShoulder.x > rightShoulder.x）、
 * 後ろなら左肩は画面の左側（leftShoulder.x < rightShoulder.x）に来る。
 * 選んだ向きと合わないコマの割合を求め、30%を超えたら警告フラグを立てる（自動修正はしない）。
 */
export function evaluateViewMismatch(
  frames: PoseFrame[],
  view: ViewType
): ViewMismatchReport {
  if (view === "side") {
    return {
      ratio: null,
      mismatchCount: 0,
      evaluatedCount: 0,
      shouldWarn: false,
    };
  }

  let evaluatedCount = 0;
  let mismatchCount = 0;

  for (const frame of frames) {
    const ls = frame.landmarks?.leftShoulder;
    const rs = frame.landmarks?.rightShoulder;
    if (!ls || !rs) continue;

    evaluatedCount++;
    const isMismatch = view === "front" ? ls.x <= rs.x : ls.x >= rs.x;
    if (isMismatch) {
      mismatchCount++;
    }
  }

  if (evaluatedCount === 0) {
    return {
      ratio: null,
      mismatchCount: 0,
      evaluatedCount: 0,
      shouldWarn: false,
    };
  }

  const ratio = mismatchCount / evaluatedCount;
  return {
    ratio,
    mismatchCount,
    evaluatedCount,
    shouldWarn: ratio > CONFIG.VIEW_MISMATCH_WARN_RATIO + 1e-9,
  };
}

/**
 * 大きさの確認：
 * 滑走者の高さ（肩と足首が両方検出されたコマの全検出点の縦幅）が、
 * 画面の高さの 1/3 未満になっているコマの割合を求める。
 */
export function evaluateSmallSubjectRatio(
  frames: PoseFrame[],
  videoHeight: number
): SmallSubjectReport {
  if (videoHeight <= 0) {
    return { ratio: null, smallCount: 0, evaluatedCount: 0 };
  }

  const minHeightPx = videoHeight * CONFIG.MIN_SUBJECT_HEIGHT_RATIO;
  let evaluatedCount = 0;
  let smallCount = 0;

  for (const frame of frames) {
    const lm = frame.landmarks;
    if (!lm) continue;
    const hasShoulder = lm.leftShoulder !== null || lm.rightShoulder !== null;
    const hasAnkle = lm.leftAnkle !== null || lm.rightAnkle !== null;
    if (!hasShoulder || !hasAnkle) continue;

    let minY = Infinity;
    let maxY = -Infinity;
    for (const joint of ALL_JOINTS) {
      const pt = lm[joint];
      if (!pt) continue;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }

    const bodyHeight = maxY - minY;
    evaluatedCount++;
    if (bodyHeight < minHeightPx) {
      smallCount++;
    }
  }

  if (evaluatedCount === 0) {
    return { ratio: null, smallCount: 0, evaluatedCount: 0 };
  }

  return {
    ratio: smallCount / evaluatedCount,
    smallCount,
    evaluatedCount,
  };
}

/**
 * ぶれの確認：
 * 同じ動画と範囲の分析結果（最大3回分）を並べ、
 * 指標ごと・左右別の値と「最大 − 最小」を計算する。
 * SPEC.md 6.3 の「意味のある差」の半分を超えたら exceedsHalf = true にする。
 */
export function buildVarianceRows(
  runs: MetricSummary[],
  view: ViewType
): VarianceRow[] {
  const recent = runs.slice(-3);
  const metrics: MetricId[] =
    view === "side"
      ? ["inner-lead"]
      : ["outer-extend", "angulation", "shin"];
  const sides: Side[] = ["left", "right"];
  const rows: VarianceRow[] = [];

  for (const metric of metrics) {
    const halfThreshold = CONFIG.MEANINGFUL_DIFF[metric] / 2;
    for (const side of sides) {
      const values = recent.map((s) => s[metric][side].value);
      const valid = values.filter((v): v is number => v !== null);
      let spread: number | null = null;
      let exceedsHalf = false;

      if (valid.length >= 2) {
        spread = Math.max(...valid) - Math.min(...valid);
        exceedsHalf = spread > halfThreshold + 1e-9;
      }

      rows.push({
        metric,
        side,
        values,
        spread,
        halfThreshold,
        exceedsHalf,
      });
    }
  }

  return rows;
}
