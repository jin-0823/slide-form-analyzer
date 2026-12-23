import { CONFIG } from "../config";
import type {
  BodyLandmarks,
  FpsOption,
  Point2D,
  PoseFrame,
} from "../types";

export type FlipGroup = "upper" | "lower";

export interface FixedFlipInterval {
  group: FlipGroup;
  startIdx: number;
  endIdx: number;
  startSec: number;
  endSec: number;
  frameCount: number;
}

export interface SuspectFlipInterval {
  group: FlipGroup;
  startIdx: number;
  endIdx: number;
  startSec: number;
  endSec: number;
  frameCount: number;
  reason: "tooLong" | "atBoundary";
}

export interface FlipFixResult {
  /** 補正後の骨格フレーム配列（入力配列は破壊しない） */
  frames: PoseFrame[];
  /** 自動で直した区間の回数 */
  fixedIntervalCount: number;
  /** 自動で直したユニークコマ数 */
  fixedFrameCount: number;
  /** 自動で直した区間一覧 */
  fixedIntervals: FixedFlipInterval[];
  /** 自動で直さなかった疑いのある区間一覧 */
  suspectIntervals: SuspectFlipInterval[];
}

interface PairNorm {
  aLeft: Point2D;
  aRight: Point2D;
  bLeft: Point2D;
  bRight: Point2D;
}

function dist(p: Point2D, q: Point2D): number {
  return Math.hypot(p.x - q.x, p.y - q.y);
}

/**
 * 腰の中点からの相対座標を胴の長さで割った正規化座標を、指定組（肩・腰 or 膝・足首）について求める。
 * 必要な点が1つでも null、または胴の長さが 0 以下の場合は null（判定しない）。
 */
function extractNormalizedGroup(
  lm: BodyLandmarks | null,
  group: FlipGroup
): PairNorm | null {
  if (
    !lm ||
    !lm.leftShoulder ||
    !lm.rightShoulder ||
    !lm.leftHip ||
    !lm.rightHip
  ) {
    return null;
  }

  const hipMid: Point2D = {
    x: (lm.leftHip.x + lm.rightHip.x) / 2,
    y: (lm.leftHip.y + lm.rightHip.y) / 2,
  };
  const shoulderMid: Point2D = {
    x: (lm.leftShoulder.x + lm.rightShoulder.x) / 2,
    y: (lm.leftShoulder.y + lm.rightShoulder.y) / 2,
  };
  const torsoLength = dist(shoulderMid, hipMid);
  if (torsoLength <= 1e-6) return null;

  const norm = (p: Point2D): Point2D => ({
    x: (p.x - hipMid.x) / torsoLength,
    y: (p.y - hipMid.y) / torsoLength,
  });

  if (group === "upper") {
    return {
      aLeft: norm(lm.leftShoulder),
      aRight: norm(lm.rightShoulder),
      bLeft: norm(lm.leftHip),
      bRight: norm(lm.rightHip),
    };
  }

  if (!lm.leftKnee || !lm.rightKnee || !lm.leftAnkle || !lm.rightAnkle) {
    return null;
  }
  return {
    aLeft: norm(lm.leftKnee),
    aRight: norm(lm.rightKnee),
    bLeft: norm(lm.leftAnkle),
    bRight: norm(lm.rightAnkle),
  };
}

function swapPairNorm(p: PairNorm): PairNorm {
  return {
    aLeft: p.aRight,
    aRight: p.aLeft,
    bLeft: p.bRight,
    bRight: p.bLeft,
  };
}

function cloneLandmarks(lm: BodyLandmarks | null): BodyLandmarks | null {
  if (!lm) return null;
  return {
    leftShoulder: lm.leftShoulder ? { ...lm.leftShoulder } : null,
    rightShoulder: lm.rightShoulder ? { ...lm.rightShoulder } : null,
    leftHip: lm.leftHip ? { ...lm.leftHip } : null,
    rightHip: lm.rightHip ? { ...lm.rightHip } : null,
    leftKnee: lm.leftKnee ? { ...lm.leftKnee } : null,
    rightKnee: lm.rightKnee ? { ...lm.rightKnee } : null,
    leftAnkle: lm.leftAnkle ? { ...lm.leftAnkle } : null,
    rightAnkle: lm.rightAnkle ? { ...lm.rightAnkle } : null,
  };
}

function swapGroupInLandmarks(lm: BodyLandmarks, group: FlipGroup): void {
  if (group === "upper") {
    const tmpS = lm.leftShoulder;
    lm.leftShoulder = lm.rightShoulder;
    lm.rightShoulder = tmpS;

    const tmpH = lm.leftHip;
    lm.leftHip = lm.rightHip;
    lm.rightHip = tmpH;
  } else {
    const tmpK = lm.leftKnee;
    lm.leftKnee = lm.rightKnee;
    lm.rightKnee = tmpK;

    const tmpA = lm.leftAnkle;
    lm.leftAnkle = lm.rightAnkle;
    lm.rightAnkle = tmpA;
  }
}

/**
 * 1つの組（肩・腰 または 膝・足首）について一時的な左右反転区間を検出する。
 * - 前のコマ（補正後）と比べ、入れ替えた移動量 < そのままの移動量 × 0.7【仮】なら反転とする
 * - 0.2秒以内に元へ戻った区間だけ自動修正対象とする【仮】
 * - 0.2秒超の区間、および先頭・末尾の区間は自動修正せず疑い区間として返す
 */
function analyzeGroupFlips(
  frames: PoseFrame[],
  group: FlipGroup,
  fps: FpsOption
): {
  fixed: FixedFlipInterval[];
  suspect: SuspectFlipInterval[];
  indicesToSwap: Set<number>;
} {
  const n = frames.length;
  const maxFixFrames = Math.floor(CONFIG.FLIP_FIX_MAX_SEC * fps + 1e-9);
  const costRatio = CONFIG.FLIP_FIX_COST_RATIO;

  // 各コマの正規化座標を抽出（null コマは判定対象外）
  const norms: (PairNorm | null)[] = frames.map((f) =>
    extractNormalizedGroup(f.landmarks, group)
  );

  // 最初と最後の有効コマを把握（先頭・末尾の境界判定に使う）
  let firstValidIdx = -1;
  let lastValidIdx = -1;
  for (let i = 0; i < n; i++) {
    if (norms[i] !== null) {
      if (firstValidIdx === -1) firstValidIdx = i;
      lastValidIdx = i;
    }
  }

  const fixed: FixedFlipInterval[] = [];
  const suspect: SuspectFlipInterval[] = [];
  const indicesToSwap = new Set<number>();

  if (firstValidIdx === -1 || firstValidIdx === lastValidIdx) {
    return { fixed, suspect, indicesToSwap };
  }

  let prevCorrected: PairNorm = norms[firstValidIdx]!;
  let inFlip = false;
  let flipStartIdx = -1;
  let flipEndIdx = -1;
  let flipValidIndices: number[] = [];

  const finalizeSegment = (reachedEnd: boolean) => {
    if (!inFlip || flipStartIdx < 0 || flipEndIdx < 0) return;
    const frameCount = flipEndIdx - flipStartIdx + 1;
    const isBoundary =
      reachedEnd || flipStartIdx <= firstValidIdx || flipEndIdx >= lastValidIdx;

    if (!isBoundary && frameCount <= maxFixFrames) {
      fixed.push({
        group,
        startIdx: flipStartIdx,
        endIdx: flipEndIdx,
        startSec: frames[flipStartIdx].t,
        endSec: frames[flipEndIdx].t,
        frameCount,
      });
      for (const idx of flipValidIndices) {
        indicesToSwap.add(idx);
      }
    } else {
      suspect.push({
        group,
        startIdx: flipStartIdx,
        endIdx: flipEndIdx,
        startSec: frames[flipStartIdx].t,
        endSec: frames[flipEndIdx].t,
        frameCount,
        reason: isBoundary ? "atBoundary" : "tooLong",
      });
    }

    inFlip = false;
    flipStartIdx = -1;
    flipEndIdx = -1;
    flipValidIndices = [];
  };

  for (let i = firstValidIdx + 1; i <= lastValidIdx; i++) {
    const cur = norms[i];
    if (!cur) {
      // 点が null のコマでは判定しない
      continue;
    }

    const stayCost =
      dist(cur.aLeft, prevCorrected.aLeft) +
      dist(cur.aRight, prevCorrected.aRight) +
      dist(cur.bLeft, prevCorrected.bLeft) +
      dist(cur.bRight, prevCorrected.bRight);

    const swapCost =
      dist(cur.aRight, prevCorrected.aLeft) +
      dist(cur.aLeft, prevCorrected.aRight) +
      dist(cur.bRight, prevCorrected.bLeft) +
      dist(cur.bLeft, prevCorrected.bRight);

    const isFlipped = stayCost > 1e-6 && swapCost < stayCost * costRatio;

    if (isFlipped) {
      if (!inFlip) {
        inFlip = true;
        flipStartIdx = i;
        flipValidIndices = [];
      }
      flipEndIdx = i;
      flipValidIndices.push(i);
      // 前のコマ（補正後）として反転を直した座標を保持する
      prevCorrected = swapPairNorm(cur);
    } else {
      if (inFlip) {
        finalizeSegment(false);
      }
      prevCorrected = cur;
    }
  }

  if (inFlip) {
    finalizeSegment(true);
  }

  return { fixed, suspect, indicesToSwap };
}

/**
 * SPEC.md 4.5（先頭）：一瞬だけの左右反転を補正する純粋関数。
 * 「肩・腰」と「膝・足首」を別々に判定し、0.2秒以内に戻った区間のみ自動で入れ替える。
 */
export function fixBriefLeftRightFlips(
  rawFrames: PoseFrame[],
  fps: FpsOption
): FlipFixResult {
  const frames: PoseFrame[] = rawFrames.map((f) => ({
    ...f,
    landmarks: cloneLandmarks(f.landmarks),
  }));

  const upper = analyzeGroupFlips(frames, "upper", fps);
  const lower = analyzeGroupFlips(frames, "lower", fps);

  const uniqueFixedFrames = new Set<number>();

  for (const idx of upper.indicesToSwap) {
    const lm = frames[idx].landmarks;
    if (lm) {
      swapGroupInLandmarks(lm, "upper");
      uniqueFixedFrames.add(idx);
    }
  }
  for (const idx of lower.indicesToSwap) {
    const lm = frames[idx].landmarks;
    if (lm) {
      swapGroupInLandmarks(lm, "lower");
      uniqueFixedFrames.add(idx);
    }
  }

  const fixedIntervals = [...upper.fixed, ...lower.fixed].sort(
    (a, b) => a.startSec - b.startSec
  );
  const suspectIntervals = [...upper.suspect, ...lower.suspect].sort(
    (a, b) => a.startSec - b.startSec
  );

  return {
    frames,
    fixedIntervalCount: fixedIntervals.length,
    fixedFrameCount: uniqueFixedFrames.size,
    fixedIntervals,
    suspectIntervals,
  };
}
