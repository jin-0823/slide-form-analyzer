import type { Advice, MetricId, MetricSummary, Technique, ViewType } from "../types";
import { isMetricMeasurableInView, type PrevProgressStatus } from "./rules";

export interface AdvicePresentation {
  /** 1. 次に意識すること（20字前後、大きく） */
  headline: string;
  /** 2. 理由（実際の数値を1つ入れる） */
  reason: string;
  /** 理由の下に小さく出す注意書き（6.5） */
  disclaimer: string | null;
  /** 3. 場面を見る対象ターン番号（-1 ならボタンなし） */
  turnIndex: number;
  /** 4. 確かさ（使ったターン数と検出率） */
  certainty: string;
  /** 6.4 (5) 前回の課題が今回測れないときの一言 */
  prevUnmeasurableNote: string | null;
}

export const ADVICE_DISCLAIMER =
  "これは体の形から出した候補です。踏む力や原因は測れません。コーチの言葉を優先してください";

function sideJa(side: "left" | "right"): string {
  return side === "right" ? "右" : "左";
}

function outerFootJa(side: "left" | "right"): string {
  // 左ターンの外足は右足、右ターンの外足は左足
  return side === "left" ? "右足" : "左足";
}

function formatDiff(metric: MetricId, diff: number): string {
  if (metric === "angulation" || metric === "shin") {
    return `${Math.round(diff)}`;
  }
  return diff.toFixed(2);
}

/**
 * 6.5 設計書どおりの文章を組み立てる純粋関数。
 * 「〜が原因です」「上手い」「下手」「まっすぐ伸ばす」は使わない。
 */
export function buildAdvicePresentation(params: {
  advice: Advice;
  technique: Technique;
  view: ViewType;
  summary: MetricSummary;
  detectionRate: number;
  prevAdviceMetric?: MetricId | null;
}): AdvicePresentation {
  const { advice, technique, view, summary, detectionRate, prevAdviceMetric } =
    params;
  const ratePct = Math.round(detectionRate * 100);

  let prevUnmeasurableNote: string | null = null;
  if (prevAdviceMetric && !isMetricMeasurableInView(prevAdviceMetric, view)) {
    prevUnmeasurableNote =
      prevAdviceMetric === "inner-lead"
        ? "前回の課題は、真横の動画で確認できます。"
        : "前回の課題は、正面・後ろの動画で確認できます。";
  }

  if (advice.kind === "retake") {
    if (advice.reason === "viewMismatch") {
      return {
        headline: "撮影の向きを確認してください",
        reason:
          "選んだ向きと骨格の左右が合わないコマが30%を超えているため、アドバイスは出しません。結果画面で向きを変更するか、左右を入れ替えて確認してください。",
        disclaimer: null,
        turnIndex: -1,
        certainty: `検出率${ratePct}%`,
        prevUnmeasurableNote,
      };
    }
    if (advice.reason === "lowDetection") {
      return {
        headline: "もう一度撮り直してみましょう",
        reason: `検出率が${ratePct}%と低いため、今回はアドバイスを出しません。全身が画面の3分の1以上に映る明るい動画で試してみてください。`,
        disclaimer: null,
        turnIndex: -1,
        certainty: `検出率${ratePct}%`,
        prevUnmeasurableNote,
      };
    }
    return {
      headline: "左右2ターン以上ある動画で試しましょう",
      reason:
        "比較できるターン数が足りないため、今回はアドバイスを出しません。左右それぞれ2ターン以上映る範囲を選んでみてください。",
      disclaimer: null,
      turnIndex: -1,
      certainty: `検出率${ratePct}%`,
      prevUnmeasurableNote,
    };
  }

  if (advice.kind === "none") {
    return {
      headline: "はっきりした差は出ていません。今の意識を続けましょう",
      reason: "左右や普段との間に、意味のある差は見つかりませんでした。",
      disclaimer: null,
      turnIndex: -1,
      certainty: `検出率${ratePct}%`,
      prevUnmeasurableNote,
    };
  }

  const s = sideJa(advice.side);
  const outerFoot = outerFootJa(advice.side);
  const comp = advice.basis === "baseline" ? "普段より" : "反対より";
  const diffStr = formatDiff(advice.metric, advice.diff);

  let headline = "";
  let reason = "";

  switch (advice.metric) {
    case "inner-lead":
      headline =
        technique === "rail"
          ? `${s}ターンで、内足を引いて押す`
          : `${s}ターンで、内足を前に出さない`;
      reason = `${s}ターンは、内足が${comp}${diffStr}だけ前に出ています（脚の長さを1とした値）。`;
      break;
    case "outer-extend":
      headline = `${s}ターンで、内足を軽くして${outerFoot}を踏む`;
      reason = `${s}ターンは、外足（${outerFoot}）の伸びが${comp}${diffStr}小さいです。`;
      break;
    case "angulation":
      headline = `${s}ターンで、頭を内側に入れず肩を水平に`;
      reason = `${s}ターンは、くの字の角度が${comp}${diffStr}度小さいです。`;
      break;
    case "shin":
      headline = `${s}ターンで、両すねを平行に`;
      reason = `${s}ターンは、すねの角度差が${comp}${diffStr}度大きいです。`;
      break;
  }

  const rTurns = summary[advice.metric].right.turns;
  const lTurns = summary[advice.metric].left.turns;
  const certainty = `右${rTurns}ターン・左${lTurns}ターンから計算。検出率${ratePct}%。`;

  return {
    headline,
    reason,
    disclaimer: ADVICE_DISCLAIMER,
    turnIndex: advice.turnIndex,
    certainty,
    prevUnmeasurableNote,
  };
}

export function formatPrevProgressLabel(status: PrevProgressStatus): string | null {
  switch (status) {
    case "improved":
      return "良くなった";
    case "unchanged":
      return "変わらない";
    case "worsened":
      return "悪くなった";
    default:
      return null;
  }
}

export function metricNameJa(metric: MetricId): string {
  switch (metric) {
    case "inner-lead":
      return "① 内足の出方";
    case "outer-extend":
      return "③ 外足の伸び";
    case "angulation":
      return "④ くの字の角度";
    case "shin":
      return "⑤ すねの角度差";
  }
}
