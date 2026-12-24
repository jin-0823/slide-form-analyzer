import type {
  BodyLandmarks,
  FpsOption,
  PoseFrame,
  Rect,
} from "../types";
import { seekVideo } from "../video/frames";
import {
  averageNearbyCandidates,
  computeAnchorColorScale,
  computeCalibratedColorSim,
  extractColorDescriptorFromCanvas,
  getShoulderAndTorso,
  type AnchorColorRef,
  type ColorDescriptor,
} from "./careful";
import {
  computeNextCropState,
  countDetectedJoints,
  detectInitialOrReselectFrame,
  expandCropAroundCenter,
  expandInitialRect,
  getHipCenter,
  hasAllRequiredJoints,
} from "./crop";
import type { PoseDetector } from "./detector";
import { selectTrack, type TrackCandidate } from "./trackSelect";

const MULTI_SCALES = [1.0, 0.75, 1.4] as const;

export interface CarefulAnchorInput {
  timeSec: number;
  box: Rect;
}

export interface RawCarefulCandidate {
  landmarks: BodyLandmarks;
  crop: Rect;
  hip: { x: number; y: number };
  torso: number;
  joints: number;
  score: number;
  colorDesc: ColorDescriptor;
  isAnchor?: boolean;
}

export interface CarefulRunCache {
  timestamps: number[];
  fps: FpsOption;
  videoWidth: number;
  videoHeight: number;
  cropMultiplier: number;
  anchors: CarefulAnchorInput[];
  anchorFrameMap: Map<number, RawCarefulCandidate>;
  rawCandidates: RawCarefulCandidate[][];
  selectedIndices: number[];
  finalFrames: PoseFrame[];
}

export interface CarefulProgressInfo {
  phase: string;
  done: number;
  total: number;
  etaSec: number | null;
  landmarks: BodyLandmarks | null;
  crop: Rect | null;
}

function meanJointScore(lm: BodyLandmarks): number {
  let sum = 0;
  let count = 0;
  for (const pt of Object.values(lm)) {
    if (pt) {
      sum += pt.visibility;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

function findNearestIndex(timestamps: number[], targetSec: number): number {
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < timestamps.length; i++) {
    const d = Math.abs(timestamps[i] - targetSec);
    if (d < bestDiff) {
      bestDiff = d;
      best = i;
    }
  }
  return best;
}

function makeCandidate(
  lm: BodyLandmarks | null,
  crop: Rect,
  fullCtx: CanvasRenderingContext2D,
  videoWidth: number,
  videoHeight: number,
  isAnchor = false
): RawCarefulCandidate | null {
  if (!lm) return null;
  // 腰か肩が見つからない候補は使わない
  const st = getShoulderAndTorso(lm);
  if (!st) return null;
  const joints = countDetectedJoints(lm);
  if (joints === 0) return null;
  const colorDesc = extractColorDescriptorFromCanvas(
    fullCtx,
    videoWidth,
    videoHeight,
    lm
  );
  return {
    landmarks: lm,
    crop,
    hip: st.hip,
    torso: st.torso,
    joints,
    score: meanJointScore(lm),
    colorDesc,
    isAnchor,
  };
}

function computeEtaSec(
  startMs: number,
  done: number,
  total: number
): number | null {
  if (done <= 0 || total <= done) return null;
  const elapsedMs = performance.now() - startMs;
  if (elapsedMs < 300) return null;
  return ((elapsedMs / done) * (total - done)) / 1000;
}

async function detectAnchorAtFrame(params: {
  video: HTMLVideoElement;
  fullCtx: CanvasRenderingContext2D;
  videoWidth: number;
  videoHeight: number;
  detector: PoseDetector;
  timeSec: number;
  box: Rect;
  cropMultiplier: number;
  signal: AbortSignal;
}): Promise<{ candidate: RawCarefulCandidate | null; crop: Rect }> {
  const {
    video,
    fullCtx,
    videoWidth,
    videoHeight,
    detector,
    timeSec,
    box,
    cropMultiplier,
    signal,
  } = params;
  await seekVideo(video, timeSec, signal);
  fullCtx.drawImage(video, 0, 0, videoWidth, videoHeight);

  const initialCrop = expandInitialRect(box, videoWidth, videoHeight);
  const initRes = await detectInitialOrReselectFrame({
    initialCrop,
    multiplier: cropMultiplier,
    detect: (crop) =>
      detector.detectInCrop(video, crop, null, { skipStrangerCheck: true }),
  });

  const cand = makeCandidate(
    initRes.outcome.landmarks,
    initRes.crop,
    fullCtx,
    videoWidth,
    videoHeight,
    true
  );
  return { candidate: cand, crop: initRes.crop };
}

async function collectPassBetween(params: {
  indices: number[];
  startCrop: Rect;
  startHip: { x: number; y: number } | null;
  timestamps: number[];
  video: HTMLVideoElement;
  fullCtx: CanvasRenderingContext2D;
  videoWidth: number;
  videoHeight: number;
  detector: PoseDetector;
  cropMultiplier: number;
  rawCandidates: RawCarefulCandidate[][];
  anchorFrameMap: Map<number, RawCarefulCandidate>;
  anchorColorRefs: AnchorColorRef[];
  anchorScale: number;
  signal: AbortSignal;
  phaseLabel: string;
  progressCounter: { done: number; total: number; startMs: number };
  onProgress: (info: CarefulProgressInfo) => void;
}): Promise<boolean> {
  const {
    indices,
    timestamps,
    video,
    fullCtx,
    videoWidth,
    videoHeight,
    detector,
    cropMultiplier,
    rawCandidates,
    anchorFrameMap,
    anchorColorRefs,
    anchorScale,
    signal,
    phaseLabel,
    progressCounter,
    onProgress,
  } = params;

  let curCrop = params.startCrop;
  let lastFullHeight = curCrop.height;
  let prevHip = params.startHip;

  for (const idx of indices) {
    if (signal.aborted) return true;
    if (anchorFrameMap.has(idx)) {
      const anc = anchorFrameMap.get(idx)!;
      curCrop = anc.crop;
      lastFullHeight = anc.crop.height;
      prevHip = anc.hip;
      continue;
    }

    try {
      await seekVideo(video, timestamps[idx], signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return true;
      throw err;
    }
    fullCtx.drawImage(video, 0, 0, videoWidth, videoHeight);

    let bestForNext: RawCarefulCandidate | null = null;
    let bestNextScore = -Infinity;

    for (const scale of MULTI_SCALES) {
      if (signal.aborted) return true;
      const crop =
        scale === 1.0 ? curCrop : expandCropAroundCenter(curCrop, scale);
      const outcome = await detector.detectInCrop(video, crop, null, {
        skipStrangerCheck: true,
      });
      const cand = makeCandidate(
        outcome.landmarks,
        crop,
        fullCtx,
        videoWidth,
        videoHeight,
        false
      );
      if (cand) {
        rawCandidates[idx].push(cand);
        const cSim = computeCalibratedColorSim(
          cand.colorDesc,
          idx,
          anchorColorRefs,
          anchorScale
        );
        const guideScore = cSim * 0.65 + (cand.joints / 8) * 0.25 + cand.score * 0.1;
        if (guideScore > bestNextScore) {
          bestNextScore = guideScore;
          bestForNext = cand;
        }
      }
      progressCounter.done++;
    }

    const nextState = computeNextCropState({
      prevCrop: bestForNext ? bestForNext.crop : curCrop,
      landmarks: bestForNext ? bestForNext.landmarks : null,
      prevHipCenter: prevHip,
      lastFullHeight,
      multiplier: cropMultiplier,
    });
    curCrop = nextState.crop;
    lastFullHeight = nextState.lastFullHeight;
    if (bestForNext) {
      const h = getHipCenter(bestForNext.landmarks);
      if (h) prevHip = h;
    }

    onProgress({
      phase: phaseLabel,
      done: progressCounter.done,
      total: progressCounter.total,
      etaSec: computeEtaSec(
        progressCounter.startMs,
        progressCounter.done,
        progressCounter.total
      ),
      landmarks: bestForNext ? bestForNext.landmarks : null,
      crop: curCrop,
    });
    await new Promise((r) => setTimeout(r, 0));
  }
  return false;
}

function buildTrackAndSelect(
  rawCandidates: RawCarefulCandidate[][],
  anchorFrameMap: Map<number, RawCarefulCandidate>,
  fps: FpsOption
): number[] {
  const anchorColorRefs: AnchorColorRef[] = Array.from(
    anchorFrameMap.entries()
  ).map(([frameIndex, cand]) => ({ frameIndex, desc: cand.colorDesc }));
  const scale = computeAnchorColorScale(anchorColorRefs);

  const trackCands: TrackCandidate[][] = rawCandidates.map((list, idx) => {
    if (anchorFrameMap.has(idx)) {
      const anc = anchorFrameMap.get(idx)!;
      return [
        {
          hip: anc.hip,
          torso: anc.torso,
          colorSim: 1,
          joints: anc.joints,
          score: anc.score,
        },
      ];
    }
    return list.map((c) => ({
      hip: c.hip,
      torso: c.torso,
      colorSim: computeCalibratedColorSim(
        c.colorDesc,
        idx,
        anchorColorRefs,
        scale
      ),
      joints: c.joints,
      score: c.score,
    }));
  });

  return selectTrack(trackCands, fps);
}

async function runFlippedAveragingForIndices(params: {
  indices: number[];
  timestamps: number[];
  video: HTMLVideoElement;
  detector: PoseDetector;
  rawCandidates: RawCarefulCandidate[][];
  anchorFrameMap: Map<number, RawCarefulCandidate>;
  selectedIndices: number[];
  finalFrames: PoseFrame[];
  signal: AbortSignal;
  progressCounter: { done: number; total: number; startMs: number };
  onProgress: (info: CarefulProgressInfo) => void;
}): Promise<boolean> {
  const {
    indices,
    timestamps,
    video,
    detector,
    rawCandidates,
    anchorFrameMap,
    selectedIndices,
    finalFrames,
    signal,
    progressCounter,
    onProgress,
  } = params;

  for (const idx of indices) {
    if (signal.aborted) return true;
    const sel = selectedIndices[idx];
    if (sel < 0) {
      finalFrames[idx] = {
        t: timestamps[idx],
        landmarks: null,
        cropRect: { x: 0, y: 0, width: 0, height: 0 },
        hasAllRequiredJoints: false,
        rejectReason: "notDetected",
      };
      progressCounter.done++;
      continue;
    }

    const chosen = anchorFrameMap.has(idx)
      ? anchorFrameMap.get(idx)!
      : rawCandidates[idx][sel];
    if (!chosen) {
      finalFrames[idx] = {
        t: timestamps[idx],
        landmarks: null,
        cropRect: { x: 0, y: 0, width: 0, height: 0 },
        hasAllRequiredJoints: false,
        rejectReason: "notDetected",
      };
      progressCounter.done++;
      continue;
    }

    try {
      await seekVideo(video, timestamps[idx], signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return true;
      throw err;
    }

    // 選ばれた枠で左右反転した画像でも検出し、点の左右を戻す
    const flippedOutcome = await detector.detectInCrop(video, chosen.crop, null, {
      skipStrangerCheck: true,
      flipHorizontal: true,
    });

    const pool: BodyLandmarks[] = anchorFrameMap.has(idx)
      ? [chosen.landmarks]
      : rawCandidates[idx].map((c) => c.landmarks);
    if (flippedOutcome.landmarks) {
      pool.push(flippedOutcome.landmarks);
    }

    const averaged = averageNearbyCandidates(chosen.landmarks, pool, 0.3);
    finalFrames[idx] = {
      t: timestamps[idx],
      landmarks: averaged,
      cropRect: chosen.crop,
      hasAllRequiredJoints: hasAllRequiredJoints(averaged),
    };

    progressCounter.done++;
    onProgress({
      phase: "反転画像で精度を上げています",
      done: progressCounter.done,
      total: progressCounter.total,
      etaSec: computeEtaSec(
        progressCounter.startMs,
        progressCounter.done,
        progressCounter.total
      ),
      landmarks: averaged,
      crop: chosen.crop,
    });
    await new Promise((r) => setTimeout(r, 0));
  }
  return false;
}

/**
 * じっくり分析の本実行（5か所囲み → 双方向・多尺度候補収集 → selectTrack → 反転平均）。
 */
export async function runCarefulAnalysis(params: {
  video: HTMLVideoElement;
  videoWidth: number;
  videoHeight: number;
  detector: PoseDetector;
  timestamps: number[];
  fps: FpsOption;
  anchors: CarefulAnchorInput[];
  cropMultiplier: number;
  signal: AbortSignal;
  onProgress: (info: CarefulProgressInfo) => void;
}): Promise<{
  rawFrames: PoseFrame[];
  cache: CarefulRunCache;
  elapsedMs: number;
  cancelled: boolean;
}> {
  const {
    video,
    videoWidth,
    videoHeight,
    detector,
    timestamps,
    fps,
    anchors,
    cropMultiplier,
    signal,
    onProgress,
  } = params;

  const n = timestamps.length;
  const fullCanvas = document.createElement("canvas");
  fullCanvas.width = videoWidth;
  fullCanvas.height = videoHeight;
  const fullCtx = fullCanvas.getContext("2d", { willReadFrequently: true })!;

  const startMs = performance.now();
  const rawCandidates: RawCarefulCandidate[][] = Array.from(
    { length: n },
    () => []
  );
  const anchorFrameMap = new Map<number, RawCarefulCandidate>();
  const anchorEntries: { idx: number; crop: Rect; hip: { x: number; y: number } | null }[] = [];

  // 概算ステップ数：囲み + 前向き(n*3) + 後ろ向き(n*3) + 反転平均(n)
  const totalSteps = anchors.length + n * 7;
  const progressCounter = { done: 0, total: totalSteps, startMs };

  // 1. 囲みコマを検出して正解として確定（colorSim = 1）
  for (let a = 0; a < anchors.length; a++) {
    if (signal.aborted) {
      return {
        rawFrames: [],
        cache: {
          timestamps,
          fps,
          videoWidth,
          videoHeight,
          cropMultiplier,
          anchors,
          anchorFrameMap,
          rawCandidates,
          selectedIndices: new Array(n).fill(-1),
          finalFrames: [],
        },
        elapsedMs: performance.now() - startMs,
        cancelled: true,
      };
    }
    const anc = anchors[a];
    const idx = findNearestIndex(timestamps, anc.timeSec);
    const { candidate, crop } = await detectAnchorAtFrame({
      video,
      fullCtx,
      videoWidth,
      videoHeight,
      detector,
      timeSec: timestamps[idx],
      box: anc.box,
      cropMultiplier,
      signal,
    });
    if (candidate) {
      anchorFrameMap.set(idx, candidate);
      rawCandidates[idx] = [candidate];
    }
    anchorEntries.push({
      idx,
      crop,
      hip: candidate ? candidate.hip : null,
    });
    progressCounter.done++;
    onProgress({
      phase: `囲んだコマを確認中 (${a + 1}/${anchors.length})`,
      done: progressCounter.done,
      total: progressCounter.total,
      etaSec: computeEtaSec(startMs, progressCounter.done, progressCounter.total),
      landmarks: candidate ? candidate.landmarks : null,
      crop,
    });
  }

  anchorEntries.sort((a, b) => a.idx - b.idx);
  const anchorColorRefs: AnchorColorRef[] = Array.from(
    anchorFrameMap.entries()
  ).map(([frameIndex, cand]) => ({ frameIndex, desc: cand.colorDesc }));
  const anchorScale = computeAnchorColorScale(anchorColorRefs);

  // 2. 隣り合う囲みの間を、前から後ろ・後ろから前の両方で追う（各コマ 1倍 / 0.75倍 / 1.4倍）
  let cancelled = false;
  for (let s = 0; s < anchorEntries.length - 1; s++) {
    const left = anchorEntries[s];
    const right = anchorEntries[s + 1];
    if (right.idx <= left.idx + 1) continue;

    const fwdIndices: number[] = [];
    for (let i = left.idx + 1; i < right.idx; i++) fwdIndices.push(i);
    cancelled = await collectPassBetween({
      indices: fwdIndices,
      startCrop: left.crop,
      startHip: left.hip,
      timestamps,
      video,
      fullCtx,
      videoWidth,
      videoHeight,
      detector,
      cropMultiplier,
      rawCandidates,
      anchorFrameMap,
      anchorColorRefs,
      anchorScale,
      signal,
      phaseLabel: `前から後ろへ候補を収集中（区間 ${s + 1}/${anchorEntries.length - 1}）`,
      progressCounter,
      onProgress,
    });
    if (cancelled) break;

    const bwdIndices: number[] = [];
    for (let i = right.idx - 1; i > left.idx; i--) bwdIndices.push(i);
    cancelled = await collectPassBetween({
      indices: bwdIndices,
      startCrop: right.crop,
      startHip: right.hip,
      timestamps,
      video,
      fullCtx,
      videoWidth,
      videoHeight,
      detector,
      cropMultiplier,
      rawCandidates,
      anchorFrameMap,
      anchorColorRefs,
      anchorScale,
      signal,
      phaseLabel: `後ろから前へ候補を収集中（区間 ${s + 1}/${anchorEntries.length - 1}）`,
      progressCounter,
      onProgress,
    });
    if (cancelled) break;
  }

  // 最初の囲みより前・最後の囲みより後にコマがあれば逆方向／順方向で補う
  if (!cancelled && anchorEntries.length > 0) {
    const first = anchorEntries[0];
    if (first.idx > 0) {
      const pre: number[] = [];
      for (let i = first.idx - 1; i >= 0; i--) pre.push(i);
      cancelled = await collectPassBetween({
        indices: pre,
        startCrop: first.crop,
        startHip: first.hip,
        timestamps,
        video,
        fullCtx,
        videoWidth,
        videoHeight,
        detector,
        cropMultiplier,
        rawCandidates,
        anchorFrameMap,
        anchorColorRefs,
        anchorScale,
        signal,
        phaseLabel: "先頭付近の候補を収集中",
        progressCounter,
        onProgress,
      });
    }
    const last = anchorEntries[anchorEntries.length - 1];
    if (!cancelled && last.idx < n - 1) {
      const post: number[] = [];
      for (let i = last.idx + 1; i < n; i++) post.push(i);
      cancelled = await collectPassBetween({
        indices: post,
        startCrop: last.crop,
        startHip: last.hip,
        timestamps,
        video,
        fullCtx,
        videoWidth,
        videoHeight,
        detector,
        cropMultiplier,
        rawCandidates,
        anchorFrameMap,
        anchorColorRefs,
        anchorScale,
        signal,
        phaseLabel: "末尾付近の候補を収集中",
        progressCounter,
        onProgress,
      });
    }
  }

  // 3. selectTrack で1本につなぐ
  const selectedIndices = buildTrackAndSelect(
    rawCandidates,
    anchorFrameMap,
    fps
  );

  // 4. 反転画像検出＋重み付き平均
  const finalFrames: PoseFrame[] = timestamps.map((t) => ({
    t,
    landmarks: null,
    cropRect: { x: 0, y: 0, width: 0, height: 0 },
    hasAllRequiredJoints: false,
    rejectReason: "notDetected",
  }));

  if (!cancelled) {
    const allIdx = Array.from({ length: n }, (_, i) => i);
    cancelled = await runFlippedAveragingForIndices({
      indices: allIdx,
      timestamps,
      video,
      detector,
      rawCandidates,
      anchorFrameMap,
      selectedIndices,
      finalFrames,
      signal,
      progressCounter,
      onProgress,
    });
  }

  const cache: CarefulRunCache = {
    timestamps,
    fps,
    videoWidth,
    videoHeight,
    cropMultiplier,
    anchors: [...anchors],
    anchorFrameMap,
    rawCandidates,
    selectedIndices,
    finalFrames,
  };

  return {
    rawFrames: finalFrames,
    cache,
    elapsedMs: performance.now() - startMs,
    cancelled,
  };
}

/**
 * 【6】途切れた所を直す：追加の囲みを1つ足し、その前後1秒だけ候補を集め直して
 * selectTrack と反転平均を再計算する。
 */
export async function repairCarefulSegment(params: {
  cache: CarefulRunCache;
  video: HTMLVideoElement;
  detector: PoseDetector;
  newAnchor: CarefulAnchorInput;
  signal: AbortSignal;
  onProgress: (info: CarefulProgressInfo) => void;
}): Promise<{
  rawFrames: PoseFrame[];
  cache: CarefulRunCache;
  cancelled: boolean;
}> {
  const { cache, video, detector, newAnchor, signal, onProgress } = params;
  const { timestamps, fps, videoWidth, videoHeight, cropMultiplier } = cache;
  const n = timestamps.length;

  const fullCanvas = document.createElement("canvas");
  fullCanvas.width = videoWidth;
  fullCanvas.height = videoHeight;
  const fullCtx = fullCanvas.getContext("2d", { willReadFrequently: true })!;

  const centerIdx = findNearestIndex(timestamps, newAnchor.timeSec);
  const winStart = findNearestIndex(timestamps, newAnchor.timeSec - 1.0);
  const winEnd = findNearestIndex(timestamps, newAnchor.timeSec + 1.0);
  const winCount = Math.max(1, winEnd - winStart + 1);

  const startMs = performance.now();
  const progressCounter = {
    done: 0,
    total: 1 + winCount * 4,
    startMs,
  };

  const { candidate, crop } = await detectAnchorAtFrame({
    video,
    fullCtx,
    videoWidth,
    videoHeight,
    detector,
    timeSec: timestamps[centerIdx],
    box: newAnchor.box,
    cropMultiplier,
    signal,
  });

  if (candidate) {
    cache.anchorFrameMap.set(centerIdx, candidate);
    cache.rawCandidates[centerIdx] = [candidate];
  }
  cache.anchors.push(newAnchor);
  progressCounter.done++;

  const anchorColorRefs: AnchorColorRef[] = Array.from(
    cache.anchorFrameMap.entries()
  ).map(([frameIndex, cand]) => ({ frameIndex, desc: cand.colorDesc }));
  const anchorScale = computeAnchorColorScale(anchorColorRefs);

  // 追加した囲みから後ろ方向（centerIdx+1 .. winEnd）と前方向（centerIdx-1 .. winStart）へ候補を補強
  const rightIndices: number[] = [];
  for (let i = centerIdx + 1; i <= winEnd; i++) rightIndices.push(i);
  let cancelled = await collectPassBetween({
    indices: rightIndices,
    startCrop: crop,
    startHip: candidate ? candidate.hip : null,
    timestamps,
    video,
    fullCtx,
    videoWidth,
    videoHeight,
    detector,
    cropMultiplier,
    rawCandidates: cache.rawCandidates,
    anchorFrameMap: cache.anchorFrameMap,
    anchorColorRefs,
    anchorScale,
    signal,
    phaseLabel: "追加した囲みから後ろ1秒を再検出中",
    progressCounter,
    onProgress,
  });

  if (!cancelled) {
    const leftIndices: number[] = [];
    for (let i = centerIdx - 1; i >= winStart; i--) leftIndices.push(i);
    cancelled = await collectPassBetween({
      indices: leftIndices,
      startCrop: crop,
      startHip: candidate ? candidate.hip : null,
      timestamps,
      video,
      fullCtx,
      videoWidth,
      videoHeight,
      detector,
      cropMultiplier,
      rawCandidates: cache.rawCandidates,
      anchorFrameMap: cache.anchorFrameMap,
      anchorColorRefs,
      anchorScale,
      signal,
      phaseLabel: "追加した囲みから前1秒を再検出中",
      progressCounter,
      onProgress,
    });
  }

  const prevSelected = cache.selectedIndices;
  const nextSelected = buildTrackAndSelect(
    cache.rawCandidates,
    cache.anchorFrameMap,
    fps
  );
  cache.selectedIndices = nextSelected;

  if (!cancelled) {
    // ウィンドウ内または選択が変わったコマだけ反転平均を再実行
    const toUpdate: number[] = [];
    for (let i = 0; i < n; i++) {
      if (
        (i >= winStart && i <= winEnd) ||
        prevSelected[i] !== nextSelected[i]
      ) {
        toUpdate.push(i);
      }
    }
    cancelled = await runFlippedAveragingForIndices({
      indices: toUpdate,
      timestamps,
      video,
      detector,
      rawCandidates: cache.rawCandidates,
      anchorFrameMap: cache.anchorFrameMap,
      selectedIndices: nextSelected,
      finalFrames: cache.finalFrames,
      signal,
      progressCounter,
      onProgress,
    });
  }

  return {
    rawFrames: cache.finalFrames,
    cache,
    cancelled,
  };
}
