import { median } from "../analysis/smooth";
import type { BodyLandmarks, JointName, LandmarkPoint, Rect } from "../types";
import { getHipCenter } from "./crop";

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

const LR_PAIRS: [JointName, JointName][] = [
  ["leftShoulder", "rightShoulder"],
  ["leftHip", "rightHip"],
  ["leftKnee", "rightKnee"],
  ["leftAnkle", "rightAnkle"],
];

/** HSV ヒストグラムのビン数：色相8×彩度3（24）＋黒・灰・白（3）= 27 */
export const COLOR_HIST_BINS = 27;

export interface ColorDescriptor {
  head: Float32Array | null;
  torso: Float32Array | null;
}

export interface AnchorColorRef {
  frameIndex: number;
  desc: ColorDescriptor;
}

/**
 * 肩の中点と腰の中点から胴の長さを求める。
 * 腰か肩が両方欠けている場合は null を返す。
 */
export function getShoulderAndTorso(lm: BodyLandmarks | null): {
  shoulder: { x: number; y: number };
  hip: { x: number; y: number };
  torso: number;
} | null {
  if (!lm) return null;
  const hip = getHipCenter(lm);
  if (!hip) return null;

  let shoulder: { x: number; y: number } | null = null;
  if (lm.leftShoulder && lm.rightShoulder) {
    shoulder = {
      x: (lm.leftShoulder.x + lm.rightShoulder.x) / 2,
      y: (lm.leftShoulder.y + lm.rightShoulder.y) / 2,
    };
  } else if (lm.leftShoulder) {
    shoulder = { x: lm.leftShoulder.x, y: lm.leftShoulder.y };
  } else if (lm.rightShoulder) {
    shoulder = { x: lm.rightShoulder.x, y: lm.rightShoulder.y };
  }
  if (!shoulder) return null;

  const torso = Math.hypot(shoulder.x - hip.x, shoulder.y - hip.y);
  if (!Number.isFinite(torso) || torso <= 1) return null;
  return { shoulder, hip, torso };
}

/**
 * 頭（肩の中点の上、幅・高さとも胴の0.6倍）と
 * 胴（肩と腰を囲む四角を横に1.3倍）の2つの範囲を返す。
 */
export function computeColorRegions(lm: BodyLandmarks): {
  head: Rect;
  torso: Rect;
} | null {
  const st = getShoulderAndTorso(lm);
  if (!st) return null;

  const headSize = st.torso * 0.6;
  const head: Rect = {
    x: st.shoulder.x - headSize / 2,
    y: st.shoulder.y - headSize,
    width: headSize,
    height: headSize,
  };

  const torsoPts = [
    lm.leftShoulder,
    lm.rightShoulder,
    lm.leftHip,
    lm.rightHip,
  ].filter((p): p is LandmarkPoint => p !== null);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of torsoPts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  const rawW = Math.max(st.torso * 0.3, maxX - minX);
  const rawH = Math.max(st.torso * 0.3, maxY - minY);
  const w = rawW * 1.3;
  const cx = (minX + maxX) / 2;
  const torso: Rect = {
    x: cx - w / 2,
    y: minY,
    width: w,
    height: rawH,
  };

  return { head, torso };
}

/**
 * RGB (0..255) を HSV 27ビン（色相8×彩度3＋黒・灰・白）に変換する。
 */
export function rgbToColorBin(r: number, g: number, b: number): number {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  const v = max;
  const s = max === 0 ? 0 : delta / max;

  // 黒・灰・白の3ビン
  if (v < 0.2) return 24; // 黒
  if (s < 0.2) {
    return v > 0.8 ? 26 : 25; // 白 : 灰
  }

  let h = 0;
  if (delta > 0) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
    if (h < 0) h += 360;
  }

  const hBin = Math.min(7, Math.floor((h % 360) / 45));
  const sBin = Math.min(2, Math.floor(((s - 0.2) / 0.8) * 3));
  return hBin * 3 + sBin;
}

/**
 * ImageData 内の指定矩形から 27ビン正規化ヒストグラムを計算する。
 */
export function computeRegionHistogram(
  imageData: { data: Uint8ClampedArray; width: number; height: number },
  rect: Rect
): Float32Array | null {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(imageData.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(imageData.height, Math.ceil(rect.y + rect.height));
  if (x1 <= x0 || y1 <= y0) return null;

  const hist = new Float32Array(COLOR_HIST_BINS);
  // 大きすぎる領域は間引いて高速に集計する
  const stepX = Math.max(1, Math.floor((x1 - x0) / 40));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 40));
  let count = 0;

  for (let y = y0; y < y1; y += stepY) {
    const rowOff = y * imageData.width * 4;
    for (let x = x0; x < x1; x += stepX) {
      const off = rowOff + x * 4;
      const bin = rgbToColorBin(
        imageData.data[off],
        imageData.data[off + 1],
        imageData.data[off + 2]
      );
      hist[bin] += 1;
      count++;
    }
  }

  if (count === 0) return null;
  for (let i = 0; i < COLOR_HIST_BINS; i++) {
    hist[i] /= count;
  }
  return hist;
}

/**
 * 動画フレームを描画した canvas から、候補骨格の頭・胴ヒストグラムを抽出する。
 */
export function extractColorDescriptorFromCanvas(
  ctx: CanvasRenderingContext2D,
  videoWidth: number,
  videoHeight: number,
  lm: BodyLandmarks
): ColorDescriptor {
  const regions = computeColorRegions(lm);
  if (!regions) return { head: null, torso: null };

  const sampleRegion = (r: Rect): Float32Array | null => {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(videoWidth, Math.ceil(r.x + r.width));
    const y1 = Math.min(videoHeight, Math.ceil(r.y + r.height));
    if (x1 <= x0 || y1 <= y0) return null;
    try {
      const img = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
      return computeRegionHistogram(img, {
        x: 0,
        y: 0,
        width: img.width,
        height: img.height,
      });
    } catch {
      return null;
    }
  };

  return {
    head: sampleRegion(regions.head),
    torso: sampleRegion(regions.torso),
  };
}

/**
 * 2つの正規化ヒストグラムのバタチャリヤ係数（0〜1）。
 */
export function bhattacharyyaCoeff(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    sum += Math.sqrt(a[i] * b[i]);
  }
  return Math.max(0, Math.min(1, sum));
}

/**
 * 頭と胴のバタチャリヤ係数を出して平均する。
 */
export function rawColorSimilarity(
  a: ColorDescriptor,
  b: ColorDescriptor
): number {
  const sims: number[] = [];
  if (a.head && b.head) sims.push(bhattacharyyaCoeff(a.head, b.head));
  if (a.torso && b.torso) sims.push(bhattacharyyaCoeff(a.torso, b.torso));
  if (sims.length === 0) return 0;
  return sims.reduce((acc, v) => acc + v, 0) / sims.length;
}

/**
 * 囲みどうしの値の中央値が 0.8 になるように比例係数を求める。
 */
export function computeAnchorColorScale(anchors: AnchorColorRef[]): number {
  if (anchors.length < 2) return 1;
  const pairSims: number[] = [];
  for (let i = 0; i < anchors.length; i++) {
    for (let j = i + 1; j < anchors.length; j++) {
      pairSims.push(rawColorSimilarity(anchors[i].desc, anchors[j].desc));
    }
  }
  const med = median(pairSims);
  if (med === null || med <= 1e-6) return 1;
  return 0.8 / med;
}

/**
 * 時間が近い囲み2つを使い、近いほう（大きいほう）の値を採って比例補正し、0〜1に収める。
 */
export function computeCalibratedColorSim(
  desc: ColorDescriptor,
  frameIndex: number,
  anchors: AnchorColorRef[],
  scale: number
): number {
  if (anchors.length === 0) return 0.8;
  const nearest = [...anchors]
    .sort(
      (a, b) =>
        Math.abs(a.frameIndex - frameIndex) - Math.abs(b.frameIndex - frameIndex)
    )
    .slice(0, 2);

  let bestRaw = 0;
  for (const anc of nearest) {
    const s = rawColorSimilarity(desc, anc.desc);
    if (s > bestRaw) bestRaw = s;
  }
  return Math.max(0, Math.min(1, bestRaw * scale));
}

/**
 * 切り抜き枠内で骨格を左右反転する（反転画像のテストや復元に使用）。
 * x座標を枠の中央で反転し、左右の関節名も入れ替える。
 */
export function flipLandmarksInCrop(
  lm: BodyLandmarks,
  crop: Rect
): BodyLandmarks {
  const mirrorX = (x: number) => 2 * crop.x + crop.width - x;
  const mirrorPt = (pt: LandmarkPoint | null): LandmarkPoint | null =>
    pt ? { x: mirrorX(pt.x), y: pt.y, visibility: pt.visibility } : null;

  return {
    leftShoulder: mirrorPt(lm.rightShoulder),
    rightShoulder: mirrorPt(lm.leftShoulder),
    leftHip: mirrorPt(lm.rightHip),
    rightHip: mirrorPt(lm.leftHip),
    leftKnee: mirrorPt(lm.rightKnee),
    rightKnee: mirrorPt(lm.leftKnee),
    leftAnkle: mirrorPt(lm.rightAnkle),
    rightAnkle: mirrorPt(lm.leftAnkle),
  };
}

/**
 * 左右反転した切り抜き画像で検出した骨格を、元の画像の座標と左右に戻す。
 */
export function unflipLandmarksInCrop(
  flippedLm: BodyLandmarks,
  crop: Rect
): BodyLandmarks {
  return flipLandmarksInCrop(flippedLm, crop);
}

function swapLeftRightLandmarks(lm: BodyLandmarks): BodyLandmarks {
  return {
    leftShoulder: lm.rightShoulder,
    rightShoulder: lm.leftShoulder,
    leftHip: lm.rightHip,
    rightHip: lm.leftHip,
    leftKnee: lm.rightKnee,
    rightKnee: lm.leftKnee,
    leftAnkle: lm.rightAnkle,
    rightAnkle: lm.leftAnkle,
  };
}

/**
 * 候補の左右が選ばれた骨格と逆になっているか判定し、逆なら入れ替えて返す。
 */
export function alignCandidateLeftRight(
  candidate: BodyLandmarks,
  reference: BodyLandmarks
): BodyLandmarks {
  let normalSum = 0;
  let swappedSum = 0;
  let pairCount = 0;

  for (const [leftKey, rightKey] of LR_PAIRS) {
    const rL = reference[leftKey];
    const rR = reference[rightKey];
    const cL = candidate[leftKey];
    const cR = candidate[rightKey];
    if (rL && rR && cL && cR) {
      normalSum +=
        Math.hypot(cL.x - rL.x, cL.y - rL.y) +
        Math.hypot(cR.x - rR.x, cR.y - rR.y);
      swappedSum +=
        Math.hypot(cR.x - rL.x, cR.y - rL.y) +
        Math.hypot(cL.x - rR.x, cL.y - rR.y);
      pairCount++;
    }
  }

  if (pairCount > 0 && swappedSum < normalSum) {
    return swapLeftRightLandmarks(candidate);
  }
  return candidate;
}

/**
 * 選ばれた候補と、腰の差が胴の 0.3 倍以内の候補を、点ごとにスコアで重みをつけて平均する。
 * 左右が逆の候補は、選ばれた候補に合わせてから使う。
 */
export function averageNearbyCandidates(
  selected: BodyLandmarks,
  candidates: BodyLandmarks[],
  maxHipDiffTorsoRatio = 0.3
): BodyLandmarks {
  const ref = getShoulderAndTorso(selected);
  if (!ref) return selected;

  const maxDist = ref.torso * maxHipDiffTorsoRatio;
  const aligned: BodyLandmarks[] = [];

  for (const cand of candidates) {
    const hip = getHipCenter(cand);
    if (!hip) continue;
    const dist = Math.hypot(hip.x - ref.hip.x, hip.y - ref.hip.y);
    if (dist > maxDist) continue;
    aligned.push(alignCandidateLeftRight(cand, selected));
  }

  if (aligned.length === 0) {
    return selected;
  }

  const out = {} as BodyLandmarks;
  for (const joint of ALL_JOINTS) {
    let sumX = 0;
    let sumY = 0;
    let sumW = 0;
    let count = 0;
    for (const lm of aligned) {
      const pt = lm[joint];
      if (!pt) continue;
      const w = Math.max(1e-4, pt.visibility);
      sumX += pt.x * w;
      sumY += pt.y * w;
      sumW += w;
      count++;
    }
    if (count === 0 || sumW <= 0) {
      out[joint] = selected[joint];
    } else {
      out[joint] = {
        x: sumX / sumW,
        y: sumY / sumW,
        visibility: sumW / count,
      };
    }
  }
  return out;
}
