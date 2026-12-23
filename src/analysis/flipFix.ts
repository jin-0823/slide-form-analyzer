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

function pairCost(p: PairNorm, q: PairNorm): number {
  return (
    dist(p.aLeft, q.aLeft) +
    dist(p.aRight, q.aRight) +
    dist(p.bLeft, q.bLeft) +
    dist(p.bRight, q.bRight)
  );
}

/**
 * 1つの組（肩・腰 または 膝・足首）について左右反転区間を検出する（SPEC.md 付録A 参考実装）。
 * - 「今は反転中か」の状態を持ち続け、切り替えた移動量が保った場合の0.7倍未満のときだけ切り替える【仮】
 * - 動画の最初の0.5秒以内に切り替わり、その後1秒以上安定していれば最初の部分を直す【仮】
 * - 0.2秒以内に元へ戻った反転だけ自動で直し、長い反転と最後まで戻らない反転は疑い区間として返す【仮】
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
  const fixed: FixedFlipInterval[] = [];
  const suspect: SuspectFlipInterval[] = [];
  const indicesToSwap = new Set<number>();
  const norms = frames.map((f) => extractNormalizedGroup(f.landmarks, group));

  // 1. 有効なコマだけをたどり、今の左右の状態を保つか、切り替えるかを決める。
  //    足が重なって判断できないコマでは、直前の状態を保つ。
  type Run = { flipped: boolean; idx: number[] };
  const runs: Run[] = [];
  let prev: PairNorm | null = null;
  let flipped = false;
  norms.forEach((cur, i) => {
    if (!cur) return;
    if (prev) {
      const keep = pairCost(flipped ? swapPairNorm(cur) : cur, prev);
      const toggle = pairCost(flipped ? cur : swapPairNorm(cur), prev);
      if (keep > 1e-6 && toggle < keep * CONFIG.FLIP_FIX_COST_RATIO) {
        flipped = !flipped;
      }
    }
    prev = flipped ? swapPairNorm(cur) : cur;
    const last = runs[runs.length - 1];
    if (last && last.flipped === flipped) last.idx.push(i);
    else runs.push({ flipped, idx: [i] });
  });

  const len = (r: Run) => r.idx[r.idx.length - 1] - r.idx[0] + 1;
  const push = (r: Run, reason: "fix" | "tooLong" | "atBoundary") => {
    const startIdx = r.idx[0];
    const endIdx = r.idx[r.idx.length - 1];
    const base = {
      group,
      startIdx,
      endIdx,
      startSec: frames[startIdx].t,
      endSec: frames[endIdx].t,
      frameCount: len(r),
    };
    if (reason === "fix") {
      fixed.push(base);
      r.idx.forEach((i) => indicesToSwap.add(i));
    } else {
      suspect.push({ ...base, reason });
    }
  };

  // 2. 動画の最初だけ左右が逆なら、最初の部分を直し、後ろを正しい向きとする。
  if (
    runs.length >= 2 &&
    len(runs[0]) <= Math.floor(CONFIG.FLIP_FIX_HEAD_MAX_SEC * fps + 1e-9) &&
    len(runs[1]) >= Math.ceil(CONFIG.FLIP_FIX_HEAD_STABLE_SEC * fps - 1e-9)
  ) {
    push(runs[0], "fix");
    runs.shift();
    runs.forEach((r) => (r.flipped = !r.flipped));
  }

  // 3. 短い反転だけ直す。長い反転と、最後まで戻らない反転は知らせるだけにする。
  const maxFix = Math.floor(CONFIG.FLIP_FIX_MAX_SEC * fps + 1e-9);
  runs.forEach((r, k) => {
    if (!r.flipped) return;
    if (k === runs.length - 1) push(r, "atBoundary");
    else push(r, len(r) <= maxFix ? "fix" : "tooLong");
  });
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
