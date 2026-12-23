import { CONFIG } from "../config";
import type { FrameMetrics, Side, Turn } from "../types";

interface ZeroCrossing {
  t: number;
  /** 前後に null が挟まっていたか（5.9 (5): 0をまたぐ時刻の前後が null なら測定不可） */
  hasNullBoundary: boolean;
}

/**
 * 5.9 ⑦ ターンの検出（正面・後ろ）
 * 1. 脚の傾きが 0 をまたぐ時刻を、前後のコマを直線で結んで求める。
 * 2. 隣り合う 2 つの時刻の間を 1 ターンとする。
 * 3. 傾きの最大が 5 度未満、または長さが 0.4 秒未満の区間は数えない【仮】。
 * 4. 最初と最後の、途中で切れた区間は数えない。
 * 5. 区間の 20% を超えて null なら測定不可【仮】。0 をまたぐ時刻の前後が null なら、その区間も測定不可。
 * 6. 正なら右ターン（外足は左）、負なら左ターン（外足は右）。
 */
export function detectTurns(frames: FrameMetrics[]): Turn[] {
  if (frames.length < 2) return [];

  const crossings: ZeroCrossing[] = [];

  // 最後の非 null コマのインデックスを追いながらゼロ交差を検出する
  let lastValidIdx = -1;
  for (let i = 0; i < frames.length; i++) {
    const val = frames[i].legLean;
    if (val === null) continue;

    if (val === 0) {
      const prevIsNull = i > 0 && frames[i - 1].legLean === null;
      const nextIsNull = i + 1 < frames.length && frames[i + 1].legLean === null;
      crossings.push({
        t: frames[i].t,
        hasNullBoundary: prevIsNull || nextIsNull,
      });
      lastValidIdx = i;
      continue;
    }

    if (lastValidIdx >= 0) {
      const prevVal = frames[lastValidIdx].legLean!;
      if (prevVal !== 0 && prevVal * val < 0) {
        const t0 = frames[lastValidIdx].t;
        const t1 = frames[i].t;
        const crossT = t0 + (-prevVal / (val - prevVal)) * (t1 - t0);
        const hadNullBetween = i - lastValidIdx > 1;
        crossings.push({
          t: crossT,
          hasNullBoundary: hadNullBetween,
        });
      }
    }

    lastValidIdx = i;
  }

  if (crossings.length < 2) return [];

  const turns: Turn[] = [];

  for (let c = 0; c < crossings.length - 1; c++) {
    const startCross = crossings[c];
    const endCross = crossings[c + 1];
    const startSec = startCross.t;
    const endSec = endCross.t;
    const durationSec = endSec - startSec;

    // 5.9 (3) 長さが 0.4 秒未満の区間は数えない
    if (durationSec < CONFIG.TURN_MIN_DURATION_SEC - 1e-9) {
      continue;
    }

    // 区間内のフレームを集計
    const inInterval = frames.filter(
      (f) => f.t >= startSec - 1e-9 && f.t <= endSec + 1e-9
    );
    if (inInterval.length === 0) continue;

    let nullCount = 0;
    let peakAbs = 0;
    let signedSum = 0;
    let validCount = 0;

    for (const f of inInterval) {
      if (f.legLean === null) {
        nullCount++;
      } else {
        validCount++;
        signedSum += f.legLean;
        const absVal = Math.abs(f.legLean);
        if (absVal > peakAbs) {
          peakAbs = absVal;
        }
      }
    }

    // 5.9 (3) 傾きの最大が 5 度未満の区間は数えない
    if (peakAbs < CONFIG.TURN_MIN_PEAK_DEG - 1e-9 || validCount === 0) {
      continue;
    }

    // 5.9 (5) 区間の 20% を超えて null、または境界前後に null があれば測定不可
    const nullRatio = nullCount / inInterval.length;
    const measurable =
      nullRatio <= CONFIG.TURN_MAX_NULL_RATIO + 1e-9 &&
      !startCross.hasNullBoundary &&
      !endCross.hasNullBoundary;

    // 5.9 (6) 正なら右ターン、負なら左ターン
    const side: Side = signedSum >= 0 ? "right" : "left";

    turns.push({
      side,
      startSec,
      endSec,
      source: "auto",
      measurable,
      values: {},
      durationSec,
      peakLeanDeg: peakAbs,
    });
  }

  return turns;
}
