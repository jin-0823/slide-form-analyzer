import { CONFIG } from "../config";
import type { MetricId, MetricSummary, Session } from "../types";
import { toLocalDateTimeString, toLocalYmd } from "../utils/date";
import type { BaselineSummary } from "./rules";

function roundMetricValue(metric: MetricId, v: number | null): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  // 6.7 数値は小数第2位まで（角度は整数）
  if (metric === "angulation" || metric === "shin") {
    return Math.round(v);
  }
  return Math.round(v * 100) / 100;
}

function roundSummary(summary: MetricSummary) {
  const metrics: MetricId[] = [
    "inner-lead",
    "outer-extend",
    "angulation",
    "shin",
  ];
  const out: Record<
    MetricId,
    {
      left: { value: number | null; turns: number };
      right: { value: number | null; turns: number };
    }
  > = {} as never;
  for (const m of metrics) {
    out[m] = {
      left: {
        value: roundMetricValue(m, summary[m].left.value),
        turns: summary[m].left.turns,
      },
      right: {
        value: roundMetricValue(m, summary[m].right.value),
        turns: summary[m].right.turns,
      },
    };
  }
  return out;
}

function roundBaseline(baseline: BaselineSummary | null | undefined) {
  if (!baseline) return null;
  const out: Record<string, { left: number | null; right: number | null }> = {};
  for (const m of ["inner-lead", "outer-extend", "angulation", "shin"] as MetricId[]) {
    const pair = baseline[m];
    if (!pair) continue;
    out[m] = {
      left: roundMetricValue(m, pair.left),
      right: roundMetricValue(m, pair.right),
    };
  }
  return out;
}

function compactSessionPayload(
  s: Session,
  baseline?: BaselineSummary | null
) {
  return {
    createdAt: toLocalDateTimeString(s.createdAt),
    sport: s.sport,
    technique: s.technique,
    capture: s.capture,
    view: s.view,
    detectionRate: Math.round(s.detectionRate * 100) / 100,
    selectedAdvice:
      s.advice.kind === "fix"
        ? {
            kind: "fix",
            metric: s.advice.metric,
            side: s.advice.side,
            basis: s.advice.basis,
            diff: roundMetricValue(s.advice.metric, s.advice.diff),
            score: Math.round(s.advice.score * 100) / 100,
          }
        : s.advice,
    summary: roundSummary(s.summary),
    baseline: roundBaseline(baseline),
    meaningfulDiff: CONFIG.MEANINGFUL_DIFF,
    coachNote: s.coachNote,
  };
}

const SINGLE_HEADER = `あなたはスキーとインラインスケートの練習相手です。
下の数値は、スマホ動画の骨格検出から計算したものです。
- 「選ばれた課題」について、練習方法を2つ、短い日本語で提案してください。1つは止まったままできるものにしてください。
- 課題は変えないでください。別の点が気になる場合は、最後に1行だけ書いてください。
- 測定不可の項目は推測しないでください。荷重、エッジの角度、速度はこの数値からは分かりません。
- 意味のある差に届かない違いは「差なし」として扱ってください。`;

const DAILY_HEADER = `あなたはスキーとインラインスケートの練習相手です。
下の数値は、スマホ動画の骨格検出から計算したものです。
- 1日分の記録です。最も多く選ばれた課題について、1日の中での変化を1〜2文でまとめ、次回の練習方法を2つ提案してください。1つは止まったままできるものにしてください。
- 課題は変えないでください。別の点が気になる場合は、最後に1行だけ書いてください。
- 測定不可の項目は推測しないでください。荷重、エッジの角度、速度はこの数値からは分かりません。
- 意味のある差に届かない違いは「差なし」として扱ってください。`;

/**
 * 6.7 「この滑りを相談」用のコピー文面（指示文＋JSON、framesなし）
 */
export function buildSingleConsultationText(
  session: Session,
  baseline?: BaselineSummary | null
): string {
  const payload = compactSessionPayload(session, baseline);
  return `${SINGLE_HEADER}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

/**
 * 6.7 「今日のまとめを相談」用のコピー文面（最大20件、新しい順、framesなし）
 */
export function buildDailySummaryConsultationText(
  sessions: Session[],
  datePrefixYmd: string
): { text: string; count: number } {
  const sameDay = sessions
    .filter((s) => toLocalYmd(s.createdAt) === datePrefixYmd)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 20);

  const payload = {
    date: datePrefixYmd,
    count: sameDay.length,
    meaningfulDiff: CONFIG.MEANINGFUL_DIFF,
    sessions: sameDay.map((s) => compactSessionPayload(s, null)),
  };

  return {
    text: `${DAILY_HEADER}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``,
    count: sameDay.length,
  };
}
