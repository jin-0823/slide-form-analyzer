import { CONFIG } from "../config";
import type {
  CaptureSettings,
  FrameMetrics,
  MetricId,
  MetricSummary,
  PoseFrame,
  RollRef,
  Side,
  Turn,
} from "../types";
import {
  calcFootVsHipOffset,
  calcFrontBackMetricsForSide,
  calcInnerLead,
  calcKneeDiffDeg,
  calcRhythmCV,
  calcShoulderTiltDeg,
  interpolateRollDeg,
} from "./metrics";
import { median } from "./smooth";

const ALL_METRICS: MetricId[] = [
  "inner-lead",
  "outer-extend",
  "angulation",
  "shin",
];

/**
 * 5.10 各ターンの指標値（values, kneeLeft, kneeRight, durationSec）を計算して埋める。
 * - ③④⑤ はターンの真ん中 40%（30〜70%）の中央値。
 * - ①② は利用者が付けたターン区間内の中央値。
 * - 有効なコマが 5 コマ未満の指標は入れない（測定不可）【仮】。
 */
export function populateTurnValues(
  turns: Turn[],
  smoothedFrames: PoseFrame[],
  frameMetrics: FrameMetrics[],
  settings: CaptureSettings,
  rollRefs: RollRef[] = []
): Turn[] {
  const isSide = settings.view === "side";
  const effectiveRollRefs = settings.capture === "follow" ? [] : rollRefs;

  return turns.map((turn) => {
    const durationSec = Math.max(0, turn.endSec - turn.startSec);
    const values: Partial<Record<MetricId, number>> = {};
    let kneeLeft: number | undefined;
    let kneeRight: number | undefined;
    let footVsHip: number | undefined;
    let kneeDiff: number | undefined;
    let foreAft: number | undefined;
    let shoulderTilt: number | undefined;

    if (!turn.measurable) {
      return {
        ...turn,
        durationSec,
        values,
        kneeLeft,
        kneeRight,
        footVsHip,
        kneeDiff,
        foreAft,
        shoulderTilt,
      };
    }

    if (isSide) {
      // ①② および 5.12 ⑧⑨⑩ はターン区間全体の中央値
      const innerLeadVals: number[] = [];
      const kneeLeftVals: number[] = [];
      const kneeRightVals: number[] = [];
      const footVsHipVals: number[] = [];
      const kneeDiffVals: number[] = [];
      const foreAftVals: number[] = [];

      for (const fm of frameMetrics) {
        if (fm.t < turn.startSec - 1e-9 || fm.t > turn.endSec + 1e-9) continue;
        if (fm.footGap !== null) {
          const innerLead = calcInnerLead(fm.footGap, turn.side);
          innerLeadVals.push(innerLead);
          if (fm.hipGap !== null && fm.hipGap !== undefined) {
            const innerHip = calcInnerLead(fm.hipGap, turn.side);
            footVsHipVals.push(calcFootVsHipOffset(innerLead, innerHip));
          }
        }
        if (fm.kneeLeft !== null) kneeLeftVals.push(fm.kneeLeft);
        if (fm.kneeRight !== null) kneeRightVals.push(fm.kneeRight);
        if (fm.kneeLeft !== null && fm.kneeRight !== null) {
          // 右ターンの外足は左、左ターンの外足は右
          const outerKnee = turn.side === "right" ? fm.kneeLeft : fm.kneeRight;
          const innerKnee = turn.side === "right" ? fm.kneeRight : fm.kneeLeft;
          kneeDiffVals.push(calcKneeDiffDeg(outerKnee, innerKnee));
        }
        if (fm.foreAft !== null && fm.foreAft !== undefined) {
          foreAftVals.push(fm.foreAft);
        }
      }

      if (innerLeadVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        values["inner-lead"] = median(innerLeadVals) ?? undefined;
      }
      if (kneeLeftVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        kneeLeft = median(kneeLeftVals) ?? undefined;
      }
      if (kneeRightVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        kneeRight = median(kneeRightVals) ?? undefined;
      }
      if (footVsHipVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        footVsHip = median(footVsHipVals) ?? undefined;
      }
      if (kneeDiffVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        kneeDiff = median(kneeDiffVals) ?? undefined;
      }
      if (foreAftVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        foreAft = median(foreAftVals) ?? undefined;
      }
    } else {
      // ③④⑤ はターンの真ん中 40%（長さの 30〜70%）の中央値
      // ターンの左右が手動変更された場合にも対応するため、turn.side を基準に計算する
      const midStart = turn.startSec + durationSec * CONFIG.TURN_MID_START_RATIO;
      const midEnd = turn.startSec + durationSec * CONFIG.TURN_MID_END_RATIO;

      const outerVals: number[] = [];
      const angVals: number[] = [];
      const shinVals: number[] = [];
      const shoulderVals: number[] = [];

      for (const pf of smoothedFrames) {
        if (pf.t < midStart - 1e-9 || pf.t > midEnd + 1e-9) continue;
        if (!pf.landmarks) continue;
        const m = calcFrontBackMetricsForSide(
          pf.landmarks,
          settings.view,
          turn.side
        );
        if (m.outerExtend !== null) outerVals.push(m.outerExtend);
        if (m.angulation !== null) angVals.push(m.angulation);
        if (m.shin !== null) shinVals.push(m.shin);
        const rollDeg = interpolateRollDeg(pf.t, effectiveRollRefs);
        const st = calcShoulderTiltDeg(pf.landmarks, turn.side, rollDeg);
        if (st !== null) shoulderVals.push(st);
      }

      if (outerVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        values["outer-extend"] = median(outerVals) ?? undefined;
      }
      if (angVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        values["angulation"] = median(angVals) ?? undefined;
      }
      if (shinVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        values["shin"] = median(shinVals) ?? undefined;
      }
      if (shoulderVals.length >= CONFIG.TURN_MIN_VALID_FRAMES) {
        shoulderTilt = median(shoulderVals) ?? undefined;
      }
    }

    return {
      ...turn,
      durationSec,
      values,
      kneeLeft,
      kneeRight,
      footVsHip,
      kneeDiff,
      foreAft,
      shoulderTilt,
    };
  });
}

/**
 * 5.10 左右（ターンの向き）別に、ターンの値の中央値を集計する。
 */
export function summarizeTurns(turns: Turn[]): MetricSummary {
  const summary = {} as MetricSummary;

  for (const metric of ALL_METRICS) {
    const leftVals: number[] = [];
    const rightVals: number[] = [];

    for (const t of turns) {
      if (!t.measurable) continue;
      const v = t.values[metric];
      if (v === undefined || !Number.isFinite(v)) continue;
      if (t.side === "left") {
        leftVals.push(v);
      } else {
        rightVals.push(v);
      }
    }

    summary[metric] = {
      left: { value: median(leftVals), turns: leftVals.length },
      right: { value: median(rightVals), turns: rightVals.length },
    };
  }

  return summary;
}

/**
 * ⑦ ターンの長さ（秒）を左右別に中央値で集計する。
 */
export function summarizeTurnDurations(
  turns: Turn[]
): Record<Side, { value: number | null; turns: number }> {
  const leftVals: number[] = [];
  const rightVals: number[] = [];

  for (const t of turns) {
    if (!t.measurable) continue;
    const dur = t.durationSec ?? t.endSec - t.startSec;
    if (dur <= 0) continue;
    if (t.side === "left") leftVals.push(dur);
    else rightVals.push(dur);
  }

  return {
    left: { value: median(leftVals), turns: leftVals.length },
    right: { value: median(rightVals), turns: rightVals.length },
  };
}

/**
 * ② 膝の角度（真横・左右の膝別）をターンの中央値から集計する。
 */
export function summarizeKneeAngles(
  turns: Turn[]
): Record<Side, { value: number | null; turns: number }> {
  const leftKneeVals: number[] = [];
  const rightKneeVals: number[] = [];

  for (const t of turns) {
    if (!t.measurable) continue;
    if (t.kneeLeft !== undefined) leftKneeVals.push(t.kneeLeft);
    if (t.kneeRight !== undefined) rightKneeVals.push(t.kneeRight);
  }

  return {
    left: { value: median(leftKneeVals), turns: leftKneeVals.length },
    right: { value: median(rightKneeVals), turns: rightKneeVals.length },
  };
}

/**
 * 5.12 表示だけの指標（⑧⑨⑩⑪⑫）を集計する。
 */
export function summarizeDisplayOnlyMetrics(turns: Turn[]): {
  footVsHip: Record<Side, { value: number | null; turns: number }>;
  kneeDiff: Record<Side, { value: number | null; turns: number }>;
  foreAft: Record<Side, { value: number | null; turns: number }>;
  rhythmCV: number | null;
  shoulderTilt: {
    left: { value: number | null; turns: number };
    right: { value: number | null; turns: number };
    avg: number | null;
  };
} {
  const aggSide = (getter: (t: Turn) => number | undefined) => {
    const left: number[] = [];
    const right: number[] = [];
    for (const t of turns) {
      if (!t.measurable) continue;
      const v = getter(t);
      if (v === undefined || !Number.isFinite(v)) continue;
      if (t.side === "left") left.push(v);
      else right.push(v);
    }
    return {
      left: { value: median(left), turns: left.length },
      right: { value: median(right), turns: right.length },
    };
  };

  const durations = turns
    .filter((t) => t.measurable)
    .map((t) => t.durationSec ?? t.endSec - t.startSec)
    .filter((d) => d > 0);

  const shoulderSides = aggSide((t) => t.shoulderTilt);
  const shoulderAvg =
    shoulderSides.left.value !== null && shoulderSides.right.value !== null
      ? (shoulderSides.left.value + shoulderSides.right.value) / 2
      : null;

  return {
    footVsHip: aggSide((t) => t.footVsHip),
    kneeDiff: aggSide((t) => t.kneeDiff),
    foreAft: aggSide((t) => t.foreAft),
    rhythmCV: calcRhythmCV(durations),
    shoulderTilt: {
      ...shoulderSides,
      avg: shoulderAvg,
    },
  };
}

/**
 * 5.11 検出率 = 必要な点がそろったコマ数 / 分析したコマ数
 * 5.3 の条件（真横でないコマ）で除いたコマは検出の失敗に数えない。
 */
export function computeDetectionRate(
  rawFrames: PoseFrame[],
  frameMetrics: FrameMetrics[],
  view: CaptureSettings["view"]
): number {
  if (rawFrames.length === 0) return 0;

  if (view !== "side") {
    const ok = rawFrames.filter((f) => f.hasAllRequiredJoints).length;
    return ok / rawFrames.length;
  }

  // 真横のとき：8部位そろっていたが 5.3 の真横条件で除かれたコマは失敗に数えない
  let okCount = 0;
  let evaluatedCount = 0;
  for (let i = 0; i < rawFrames.length; i++) {
    const rf = rawFrames[i];
    const fm = frameMetrics[i];
    if (rf.hasAllRequiredJoints && fm && fm.isSideAligned === false) {
      continue;
    }
    evaluatedCount++;
    if (rf.hasAllRequiredJoints) {
      okCount++;
    }
  }
  return evaluatedCount === 0 ? 0 : okCount / evaluatedCount;
}
