import { median } from "../analysis/smooth";
import { CONFIG } from "../config";
import { toLocalYmd } from "../utils/date";
import type {
  Advice,
  AnalysisMode,
  CaptureType,
  MetricId,
  MetricSummary,
  Session,
  Side,
  Sport,
  Technique,
  Turn,
  ViewType,
} from "../types";

/** 6.3 の表の順（同点時の優先順） */
export const METRIC_PRIORITY_ORDER: MetricId[] = [
  "inner-lead",
  "outer-extend",
  "angulation",
  "shin",
];

/** 6.3 各指標の悪い向き */
export const METRIC_BAD_DIRECTION: Record<MetricId, "higher" | "lower"> = {
  "inner-lead": "higher",
  "outer-extend": "lower",
  angulation: "lower",
  shin: "higher",
};

export type BaselineSummary = Partial<
  Record<MetricId, Record<Side, number | null>>
>;

export interface BaselineCondition {
  sport: Sport;
  technique: Technique;
  capture: CaptureType;
  view: ViewType;
  modelId: string;
  dtype: string;
  mode?: AnalysisMode;
}

export interface VideoIdentity {
  videoName: string;
  videoSize?: number;
  range: { startSec: number; endSec: number };
}

/**
 * 6.2 「同じ動画」の判定：
 * ファイル名とファイルサイズ（videoSize）が同じで、分析した範囲が重なるもの。
 * videoSize がない古い記録は、ファイル名と範囲だけで判断する。
 */
export function isSameVideo(a: VideoIdentity, b: VideoIdentity): boolean {
  if (a.videoName !== b.videoName) return false;
  if (
    a.videoSize !== undefined &&
    b.videoSize !== undefined &&
    a.videoSize !== b.videoSize
  ) {
    return false;
  }
  return (
    a.range.startSec < b.range.endSec - 1e-9 &&
    b.range.startSec < a.range.endSec - 1e-9
  );
}

/**
 * 同じ動画の記録は一番新しい 1 件だけを残す（createdAt 降順を前提／内部でソート）。
 */
export function dedupeSessionsByVideo(sessions: Session[]): Session[] {
  const sorted = [...sessions].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  const kept: Session[] = [];
  for (const s of sorted) {
    if (!kept.some((k) => isSameVideo(k, s))) {
      kept.push(s);
    }
  }
  return kept;
}

/**
 * 6.2 今分析している動画と同じ動画の記録を飛ばし、別の動画の直近の記録を返す。
 */
export function findPreviousDifferentVideoSession(
  sessions: Session[],
  currentVideo: VideoIdentity,
  excludeSessionId?: string
): Session | null {
  const sorted = [...sessions].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  for (const s of sorted) {
    if (excludeSessionId && s.id === excludeSessionId) continue;
    if (isSameVideo(s, currentVideo)) continue;
    return s;
  }
  return null;
}

/**
 * 6.2 普段の自分（基準）を計算する。
 * 種目・練習内容・撮り方・向き・モデル・dtype がすべて同じ記録のうち、
 * 同じ動画は一番新しい 1 件のみを使い（今分析中の動画と同じものは除外）、
 * 検出率 70% 以上の直近 5 件の中央値（左右別）。
 * 3 件未満なら基準なし（null）を返す。
 */
export function computeBaseline(
  sessions: Session[],
  condition: BaselineCondition,
  excludeSessionId?: string,
  currentVideo?: VideoIdentity
): BaselineSummary | null {
  const filtered = sessions.filter(
    (s) =>
      s.id !== excludeSessionId &&
      (!currentVideo || !isSameVideo(s, currentVideo)) &&
      s.sport === condition.sport &&
      s.technique === condition.technique &&
      s.capture === condition.capture &&
      s.view === condition.view &&
      s.modelId === condition.modelId &&
      s.dtype === condition.dtype &&
      (s.mode ?? "fast") === (condition.mode ?? "fast") &&
      s.detectionRate >= CONFIG.MIN_DETECTION_RATE - 1e-9
  );

  const matching = dedupeSessionsByVideo(filtered).slice(0, 5);

  if (matching.length < 3) {
    return null;
  }

  const baseline: BaselineSummary = {};
  for (const metric of METRIC_PRIORITY_ORDER) {
    const leftVals: number[] = [];
    const rightVals: number[] = [];
    for (const s of matching) {
      const lv = s.summary[metric]?.left?.value;
      const rv = s.summary[metric]?.right?.value;
      if (lv !== null && lv !== undefined && Number.isFinite(lv)) {
        leftVals.push(lv);
      }
      if (rv !== null && rv !== undefined && Number.isFinite(rv)) {
        rightVals.push(rv);
      }
    }
    baseline[metric] = {
      left: leftVals.length >= 3 ? median(leftVals) : null,
      right: rightVals.length >= 3 ? median(rightVals) : null,
    };
  }
  return baseline;
}

/**
 * 5.10 真横の ①（inner-lead）は 1 本に 1 ターンしか映らないことが多いため、
 * 同じ日・同じ種目・同じ練習内容の動画をまとめて左右のターンを合算できる。
 */
export function mergeSameDaySideSummary(
  currentSummary: MetricSummary,
  currentDateIso: string,
  currentSport: Sport,
  currentTechnique: Technique,
  pastSessions: Session[],
  excludeSessionId?: string
): MetricSummary {
  const dayPrefix = toLocalYmd(currentDateIso);
  const sameDay = pastSessions.filter(
    (s) =>
      s.id !== excludeSessionId &&
      s.view === "side" &&
      s.sport === currentSport &&
      s.technique === currentTechnique &&
      toLocalYmd(s.createdAt) === dayPrefix &&
      s.detectionRate >= CONFIG.MIN_DETECTION_RATE - 1e-9
  );

  if (sameDay.length === 0) return currentSummary;

  const leftVals: number[] = [];
  const rightVals: number[] = [];
  let leftTurns = currentSummary["inner-lead"].left.turns;
  let rightTurns = currentSummary["inner-lead"].right.turns;

  if (currentSummary["inner-lead"].left.value !== null) {
    for (let i = 0; i < currentSummary["inner-lead"].left.turns; i++) {
      leftVals.push(currentSummary["inner-lead"].left.value);
    }
  }
  if (currentSummary["inner-lead"].right.value !== null) {
    for (let i = 0; i < currentSummary["inner-lead"].right.turns; i++) {
      rightVals.push(currentSummary["inner-lead"].right.value);
    }
  }

  for (const s of sameDay) {
    for (const t of s.turns) {
      if (!t.measurable) continue;
      const v = t.values["inner-lead"];
      if (v === undefined || !Number.isFinite(v)) continue;
      if (t.side === "left") {
        leftVals.push(v);
        leftTurns++;
      } else {
        rightVals.push(v);
        rightTurns++;
      }
    }
  }

  return {
    ...currentSummary,
    "inner-lead": {
      left: { value: median(leftVals), turns: leftTurns },
      right: { value: median(rightVals), turns: rightTurns },
    },
  };
}

/**
 * 指定した向きで測れる指標かどうか（5.2）。
 */
export function isMetricMeasurableInView(
  metric: MetricId,
  view: ViewType
): boolean {
  if (view === "side") return metric === "inner-lead";
  return metric !== "inner-lead";
}

interface Candidate {
  metric: MetricId;
  side: Side;
  basis: "leftRight" | "baseline";
  diff: number;
  score: number;
}

export interface SelectAdviceInput {
  summary: MetricSummary;
  turns: Turn[];
  detectionRate: number;
  view?: ViewType;
  viewMismatchWarning?: boolean;
  baseline?: BaselineSummary | null;
  focusMetric?: MetricId | null;
  prevAdviceMetric?: MetricId | null;
  enabledMetrics?: Partial<Record<MetricId, boolean>>;
}

function findWorstTurnIndex(
  turns: Turn[],
  metric: MetricId,
  side: Side
): number {
  const badDir = METRIC_BAD_DIRECTION[metric];
  let bestIdx = -1;
  let worstVal = badDir === "higher" ? -Infinity : Infinity;

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t.measurable || t.side !== side) continue;
    const v = t.values[metric];
    if (v === undefined || !Number.isFinite(v)) continue;
    if (
      (badDir === "higher" && v > worstVal) ||
      (badDir === "lower" && v < worstVal)
    ) {
      worstVal = v;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * 6.3〜6.4 次に直す点を 1 つ選ぶ純粋関数。
 */
export function selectAdvice(input: SelectAdviceInput): Advice {
  const EPS = 1e-9;

  // 5.11 検出率 70% 未満は撮り直し
  if (input.detectionRate < CONFIG.MIN_DETECTION_RATE - EPS) {
    return { kind: "retake", reason: "lowDetection" };
  }

  // 6.4 向きの警告が出ているときはアドバイスを出さず向きの確認を促す
  if (input.viewMismatchWarning) {
    return { kind: "retake", reason: "viewMismatch" };
  }

  const enabled: Record<MetricId, boolean> = {
    "inner-lead":
      input.enabledMetrics?.["inner-lead"] ??
      CONFIG.ADVICE_ENABLED_METRICS["inner-lead"],
    "outer-extend":
      input.enabledMetrics?.["outer-extend"] ??
      CONFIG.ADVICE_ENABLED_METRICS["outer-extend"],
    angulation:
      input.enabledMetrics?.angulation ??
      CONFIG.ADVICE_ENABLED_METRICS.angulation,
    shin: input.enabledMetrics?.shin ?? CONFIG.ADVICE_ENABLED_METRICS.shin,
  };

  const candidates: Candidate[] = [];
  let hasAnyComparableMetric = false;

  for (const metric of METRIC_PRIORITY_ORDER) {
    if (!enabled[metric]) continue;
    if (input.view && !isMetricMeasurableInView(metric, input.view)) continue;

    const threshold = CONFIG.MEANINGFUL_DIFF[metric];
    const badDir = METRIC_BAD_DIRECTION[metric];
    const leftEntry = input.summary[metric].left;
    const rightEntry = input.summary[metric].right;

    // 左右の差による点（左右それぞれ 2 ターン以上のときのみ：5.10）
    let lrScore = 0;
    let lrDiff = 0;
    let lrSide: Side = "right";
    const canCompareLR =
      leftEntry.value !== null &&
      rightEntry.value !== null &&
      leftEntry.turns >= 2 &&
      rightEntry.turns >= 2;

    if (canCompareLR) {
      hasAnyComparableMetric = true;
      const lv = leftEntry.value!;
      const rv = rightEntry.value!;
      lrDiff = Math.abs(rv - lv);
      lrScore = lrDiff / threshold;
      if (badDir === "higher") {
        lrSide = rv >= lv ? "right" : "left";
      } else {
        lrSide = rv <= lv ? "right" : "left";
      }
    }

    // 普段との差による点（基準があるときだけ、左右別）
    let baseScore = 0;
    let baseDiff = 0;
    let baseSide: Side = "right";
    let canCompareBase = false;
    const basePair = input.baseline?.[metric];
    if (basePair) {
      const checkSide = (side: Side, curVal: number | null, baseVal: number | null) => {
        if (curVal === null || baseVal === null) return;
        canCompareBase = true;
        const badChange = badDir === "higher" ? curVal - baseVal : baseVal - curVal;
        if (badChange > 0) {
          const s = badChange / threshold;
          if (s > baseScore + EPS) {
            baseScore = s;
            baseDiff = badChange;
            baseSide = side;
          }
        }
      };
      checkSide("left", leftEntry.value, basePair.left);
      checkSide("right", rightEntry.value, basePair.right);
      if (canCompareBase) hasAnyComparableMetric = true;
    }

    // 上の 2 つの大きいほう。1 未満なら候補から外す
    const useBase = baseScore > lrScore + EPS;
    const rawScore = useBase ? baseScore : lrScore;
    if (rawScore < 1 - EPS) continue;

    // 今の課題なら × 1.5
    const finalScore =
      input.focusMetric === metric ? rawScore * 1.5 : rawScore;

    candidates.push({
      metric,
      side: useBase ? baseSide : lrSide,
      basis: useBase ? "baseline" : "leftRight",
      diff: useBase ? baseDiff : lrDiff,
      score: finalScore,
    });
  }

  // 6.4 (6) 左右の比較も普段との比較もできる指標が 1 つもなければ fewTurns
  if (!hasAnyComparableMetric) {
    return { kind: "retake", reason: "fewTurns" };
  }

  // 6.4 (4) 候補がなければ差なし
  if (candidates.length === 0) {
    return { kind: "none" };
  }

  // 6.4 (1) 点が最大の候補を選ぶ。同点なら 6.3 の表の上から選ぶ
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].score > best.score + EPS) {
      best = candidates[i];
    }
  }

  // 6.4 (3) ころころ変えない：前回の課題がまだ候補に残っていれば、1.5倍を超えない限り続ける
  let chosen = best;
  if (input.prevAdviceMetric) {
    const prevCand = candidates.find((c) => c.metric === input.prevAdviceMetric);
    if (prevCand && best.metric !== prevCand.metric) {
      if (best.score <= prevCand.score * 1.5 + EPS) {
        chosen = prevCand;
      }
    }
  }

  const turnIndex = findWorstTurnIndex(input.turns, chosen.metric, chosen.side);

  return {
    kind: "fix",
    metric: chosen.metric,
    side: chosen.side,
    basis: chosen.basis,
    diff: chosen.diff,
    score: chosen.score,
    turnIndex,
  };
}

export type PrevProgressStatus = "improved" | "unchanged" | "worsened" | null;

/**
 * 7章：前回の課題がどうなったか（良くなった／変わらない／悪くなった）。
 * 意味のある差に届かなければ「変わらない」。
 */
export function evaluatePrevTaskProgress(
  prevAdvice: Advice | null,
  prevSummary: MetricSummary | null,
  currentSummary: MetricSummary
): PrevProgressStatus {
  if (!prevAdvice || prevAdvice.kind !== "fix" || !prevSummary) return null;
  const { metric, side } = prevAdvice;
  const prevVal = prevSummary[metric][side].value;
  const curVal = currentSummary[metric][side].value;
  if (prevVal === null || curVal === null) return null;

  const threshold = CONFIG.MEANINGFUL_DIFF[metric];
  const badDir = METRIC_BAD_DIRECTION[metric];
  // 正なら改善、負なら悪化
  const improvement =
    badDir === "higher" ? prevVal - curVal : curVal - prevVal;

  if (improvement >= threshold - 1e-9) return "improved";
  if (improvement <= -threshold + 1e-9) return "worsened";
  return "unchanged";
}
