import { CONFIG } from "../config";
import type { BodyLandmarks, JointName, Point2D, Rect } from "../types";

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

/**
 * 指定中心と縦の長さから、必ず横3：縦4（width = height * 0.75）の矩形を作る。
 * 動画端ではみ出した部分は描画時に黒で埋めるため、ここでは縦横比を崩さない（設計書 4.3）。
 */
export function make3By4Rect(
  centerX: number,
  centerY: number,
  height: number
): Rect {
  const h = Math.max(4, height);
  const w = h * CONFIG.CROP_ASPECT_RATIO;
  return {
    x: centerX - w / 2,
    y: centerY - h / 2,
    width: w,
    height: h,
  };
}

/**
 * 同じ中心を保ったまま、縦横を指定倍率（既定 1.5 倍）に広げた 3:4 矩形を返す。
 * 1点でも欠けたコマの再検出（4.3 (5)）に使う。
 */
export function expandCropAroundCenter(
  crop: Rect,
  scale: number = CONFIG.CROP_RETRY_EXPAND_SCALE
): Rect {
  const cx = crop.x + crop.width / 2;
  const cy = crop.y + crop.height / 2;
  return make3By4Rect(cx, cy, crop.height * scale);
}

/**
 * 4.3 (1) 最初のコマの1回目用：囲まれた四角を縦横 1.5 倍に広げ、横3：縦4 に整える。
 */
export function expandInitialRect(
  box: Rect,
  _videoWidth: number,
  _videoHeight: number,
  scale: number = CONFIG.CROP_INITIAL_SCALE
): Rect {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const expandedW = box.width * scale;
  const expandedH = box.height * scale;
  const height = Math.max(
    expandedH,
    expandedW / CONFIG.CROP_ASPECT_RATIO,
    4
  );
  return make3By4Rect(cx, cy, height);
}

/**
 * 4.3 (2) 長い辺が 640px になるように拡大・縮小したサイズを求める。
 */
export function computeScaledSize(
  cropWidth: number,
  cropHeight: number,
  maxEdge: number = CONFIG.CROP_MAX_EDGE_PX
): { width: number; height: number } {
  const longest = Math.max(cropWidth, cropHeight, 1);
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(cropWidth * scale)),
    height: Math.max(1, Math.round(cropHeight * scale)),
  };
}

/**
 * 4.3 (3) 切り抜き内の正規化座標（0〜1）を、元動画のピクセル座標に戻す。
 */
export function mapCropNormalizedToVideoPixel(
  normX: number,
  normY: number,
  crop: Rect
): Point2D {
  return {
    x: crop.x + normX * crop.width,
    y: crop.y + normY * crop.height,
  };
}

function midpointOrAvailable(
  a: Point2D | null,
  b: Point2D | null
): Point2D | null {
  if (a && b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  return a ?? b ?? null;
}

export function getHipCenter(landmarks: BodyLandmarks): Point2D | null {
  return midpointOrAvailable(landmarks.leftHip, landmarks.rightHip);
}

export function getShoulderCenter(landmarks: BodyLandmarks): Point2D | null {
  return midpointOrAvailable(landmarks.leftShoulder, landmarks.rightShoulder);
}

export function distance2D(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * 検出できた関節点の個数（0〜8）を返す。
 */
export function countDetectedJoints(landmarks: BodyLandmarks | null): number {
  if (!landmarks) return 0;
  let count = 0;
  for (const joint of ALL_JOINTS) {
    if (landmarks[joint] !== null) count++;
  }
  return count;
}

/**
 * 必要な8部位がすべて非 null かを判定する。
 */
export function hasAllRequiredJoints(landmarks: BodyLandmarks): boolean {
  return ALL_JOINTS.every((joint) => landmarks[joint] !== null);
}

export interface StrangerCheckContext {
  /** 直前に検出できた腰の位置（初回・囲み直し直後は null → 枠中央と比較） */
  prevHipCenter: Point2D | null;
  /** 最後に8点そろったコマの骨格（初回・囲み直し直後は null） */
  lastFullLandmarks: BodyLandmarks | null;
  /** 続けて捨てた・見失ったコマ数 */
  consecutiveMisses: number;
}

export interface StrangerCheckResult {
  isStranger: boolean;
  /** 胴の長さ以上ずれたが、3条件を満たして揺れと判断して残したか */
  keptAsShake: boolean;
}

/**
 * 2つの骨格間の「姿勢の差」を計算する。
 * 各点を「腰の中心からの位置 ÷ 胴の長さ」に直し、両方にある同じ点どうしの距離を平均する。
 * 両方にある点が 6 点未満、または胴の長さが計算できない場合は null。
 */
export function computePoseDifference(
  cur: BodyLandmarks,
  ref: BodyLandmarks
): number | null {
  const curHip = getHipCenter(cur);
  const curSh = getShoulderCenter(cur);
  const refHip = getHipCenter(ref);
  const refSh = getShoulderCenter(ref);
  if (!curHip || !curSh || !refHip || !refSh) return null;

  const curTorso = distance2D(curSh, curHip);
  const refTorso = distance2D(refSh, refHip);
  if (curTorso <= 1e-6 || refTorso <= 1e-6) return null;

  let sum = 0;
  let common = 0;
  for (const joint of ALL_JOINTS) {
    const cp = cur[joint];
    const rp = ref[joint];
    if (!cp || !rp) continue;
    const cnx = (cp.x - curHip.x) / curTorso;
    const cny = (cp.y - curHip.y) / curTorso;
    const rnx = (rp.x - refHip.x) / refTorso;
    const rny = (rp.y - refHip.y) / refTorso;
    sum += Math.hypot(cnx - rnx, cny - rny);
    common++;
  }

  if (common < CONFIG.STRANGER_MIN_COMMON_JOINTS) {
    return null;
  }
  return sum / common;
}

/**
 * 4.3 (6) 別人の判定（位置だけで決めず、カメラ揺れと別人を区別する）：
 * - 最初のコマと囲み直しの直後（prevHipCenter === null）は枠の中央と比べる。
 * - 腰のずれが胴の長さ未満なら本人とする。
 * - 胴の長さ以上ずれたときは、最後に8点そろったコマと比べ、
 *   a. 胴の長さの比が 0.7〜1.4
 *   b. 腰のずれが胴の長さの (2.5 + 0.5 × 連続欠損コマ数) 倍以下
 *   c. 姿勢の差（共通6点以上）が min(0.35, 0.20 + 0.02 × 連続欠損コマ数) 以下
 *   をすべて満たせば揺れと判断して本人として残し、1つでも外れたら別人とする。
 */
export function evaluateStrangerCheck(
  crop: Rect,
  landmarks: BodyLandmarks,
  context?: StrangerCheckContext | null
): StrangerCheckResult {
  const hipCenter = getHipCenter(landmarks);
  const shoulderCenter = getShoulderCenter(landmarks);
  if (!hipCenter || !shoulderCenter) {
    return { isStranger: false, keptAsShake: false };
  }
  const torsoLength = distance2D(shoulderCenter, hipCenter);
  if (torsoLength <= 0) {
    return { isStranger: false, keptAsShake: false };
  }

  // 最初のコマと囲み直しの直後は枠の中央と比べる
  if (!context || context.prevHipCenter === null) {
    const cropCenter: Point2D = {
      x: crop.x + crop.width / 2,
      y: crop.y + crop.height / 2,
    };
    const drift = distance2D(hipCenter, cropCenter);
    return {
      isStranger: drift >= torsoLength * CONFIG.HIP_DRIFT_TORSO_RATIO,
      keptAsShake: false,
    };
  }

  const drift = distance2D(hipCenter, context.prevHipCenter);
  if (drift < torsoLength * CONFIG.HIP_DRIFT_TORSO_RATIO) {
    return { isStranger: false, keptAsShake: false };
  }

  // 胴の長さ以上ずれた → 最後に8点そろったコマと比較
  const ref = context.lastFullLandmarks;
  if (!ref) {
    return { isStranger: true, keptAsShake: false };
  }
  const refHip = getHipCenter(ref);
  const refSh = getShoulderCenter(ref);
  if (!refHip || !refSh) {
    return { isStranger: true, keptAsShake: false };
  }
  const refTorso = distance2D(refSh, refHip);
  if (refTorso <= 1e-6) {
    return { isStranger: true, keptAsShake: false };
  }

  // a. 胴の長さの比が 0.7〜1.4
  const torsoRatio = torsoLength / refTorso;
  if (
    torsoRatio < CONFIG.STRANGER_TORSO_RATIO_MIN - 1e-9 ||
    torsoRatio > CONFIG.STRANGER_TORSO_RATIO_MAX + 1e-9
  ) {
    return { isStranger: true, keptAsShake: false };
  }

  // b. 腰のずれが胴の長さの (2.5 + 0.5 × 連続欠損コマ数) 倍以下
  const misses = Math.max(0, context.consecutiveMisses);
  const maxDriftMult =
    CONFIG.STRANGER_MAX_DRIFT_BASE + CONFIG.STRANGER_MAX_DRIFT_PER_MISS * misses;
  if (drift > torsoLength * maxDriftMult + 1e-9) {
    return { isStranger: true, keptAsShake: false };
  }

  // c. 姿勢の差が min(0.35, 0.20 + 0.02 × 連続欠損コマ数) 以下（共通6点以上）
  const poseDiff = computePoseDifference(landmarks, ref);
  if (poseDiff === null) {
    return { isStranger: true, keptAsShake: false };
  }
  const maxPoseDiff = Math.min(
    CONFIG.STRANGER_POSE_DIFF_MAX,
    CONFIG.STRANGER_POSE_DIFF_BASE + CONFIG.STRANGER_POSE_DIFF_PER_MISS * misses
  );
  if (poseDiff > maxPoseDiff + 1e-9) {
    return { isStranger: true, keptAsShake: false };
  }

  return { isStranger: false, keptAsShake: true };
}

/**
 * 後方互換ラッパー（単純に別人かどうかを boolean で返す）。
 */
export function isHipDriftExceeded(
  crop: Rect,
  landmarks: BodyLandmarks,
  prevHipCenter?: Point2D | null,
  lastFullLandmarks?: BodyLandmarks | null,
  consecutiveMisses = 0
): boolean {
  return evaluateStrangerCheck(crop, landmarks, {
    prevHipCenter: prevHipCenter ?? null,
    lastFullLandmarks: lastFullLandmarks ?? null,
    consecutiveMisses,
  }).isStranger;
}

/**
 * 非 null の点を囲む四角（minX..maxX, minY..maxY）の中心と広がりを求める。
 */
function computePointsBounds(landmarks: BodyLandmarks): {
  centerX: number;
  centerY: number;
  vertSpread: number;
  horizSpread: number;
  count: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const joint of ALL_JOINTS) {
    const pt = landmarks[joint];
    if (!pt) continue;
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
    count++;
  }
  return {
    centerX: count > 0 ? (minX + maxX) / 2 : 0,
    centerY: count > 0 ? (minY + maxY) / 2 : 0,
    vertSpread: count >= 2 ? maxY - minY : 0,
    horizSpread: count >= 2 ? maxX - minX : 0,
    count,
  };
}

/**
 * 4.3 (1) 最初のコマおよび囲み直し時の2回目検出用に、
 * 検出した点の中心（8点そろっていれば8点の中心）と max(縦広がり, 横広がり/0.75) × 倍率 で
 * 横3：縦4 の切り抜き枠を作る。
 */
export function computeBodyCropRect(
  landmarks: BodyLandmarks,
  multiplier: number = CONFIG.CROP_BODY_HEIGHT_MULTIPLIER
): Rect | null {
  const b = computePointsBounds(landmarks);
  if (b.count < 2) return null;
  const base = Math.max(b.vertSpread, b.horizSpread / CONFIG.CROP_ASPECT_RATIO);
  if (base <= 1) return null;
  return make3By4Rect(b.centerX, b.centerY, base * multiplier);
}

export interface NextCropUpdate {
  crop: Rect;
  lastFullHeight: number;
}

/**
 * 4.3 (4) 次のコマの切り抜き領域（横3：縦4）を求める。
 * - 8点すべて検出できたコマ：8点を囲む四角の中心を次の中心にし、
 *   縦 = max(縦の広がり, 横の広がり ÷ 0.75) × 倍率。
 *   大きくするときはすぐ変え、小さくするときだけ前の値と平均する。
 * - 1点でも欠けたコマ（landmarks === null 含む）：
 *   広がりから大きさを計算しない。枠の中心は腰が動いた分だけ動かし（腰が見えなければ動かさない）、
 *   縦は 1.15 倍に広げる（上限は最後に8点そろったときに決めた大きさの 1.5 倍）。
 */
export function computeNextCropState(params: {
  prevCrop: Rect;
  landmarks: BodyLandmarks | null;
  prevHipCenter: Point2D | null;
  lastFullHeight: number;
  multiplier?: number;
}): NextCropUpdate {
  const { prevCrop, landmarks, prevHipCenter, lastFullHeight } = params;
  const multiplier = params.multiplier ?? CONFIG.CROP_BODY_HEIGHT_MULTIPLIER;

  if (landmarks && hasAllRequiredJoints(landmarks)) {
    const b = computePointsBounds(landmarks);
    const base = Math.max(
      b.vertSpread,
      b.horizSpread / CONFIG.CROP_ASPECT_RATIO
    );
    const targetH = base > 1 ? base * multiplier : prevCrop.height;
    // 大きくするときはすぐ変える。小さくするときだけ前の値と平均する
    const nextH =
      targetH >= prevCrop.height ? targetH : (targetH + prevCrop.height) / 2;
    return {
      crop: make3By4Rect(b.centerX, b.centerY, nextH),
      lastFullHeight: nextH,
    };
  }

  // 1点でも欠けたコマ：中心は腰が動いた分だけ動かし、縦は 1.15 倍（上限 lastFullHeight * 1.5）
  let cx = prevCrop.x + prevCrop.width / 2;
  let cy = prevCrop.y + prevCrop.height / 2;
  if (landmarks && prevHipCenter) {
    const curHip = getHipCenter(landmarks);
    if (curHip) {
      cx += curHip.x - prevHipCenter.x;
      cy += curHip.y - prevHipCenter.y;
    }
  }

  const maxH = lastFullHeight * CONFIG.CROP_MISSING_MAX_SCALE;
  // 検出し直しで大きい枠を採用した直後も、上限（lastFullHeight * 1.5）を超えないよう上限まで戻す
  const nextH = Math.min(
    prevCrop.height * CONFIG.CROP_MISSING_EXPAND_SCALE,
    maxH
  );

  return {
    crop: make3By4Rect(cx, cy, nextH),
    lastFullHeight,
  };
}

export interface InitialPassOutcome<T extends { landmarks: BodyLandmarks | null; hasAllRequiredJoints: boolean }> {
  outcome: T;
  crop: Rect;
  retried: boolean;
}

/**
 * 最初のコマおよび囲み直し時の2回検出フロー：
 * - 1回目（囲みの1.5倍・3:4）で8点そろったら、見つかった体から枠を作り直して2回目を採用。
 * - 1回目で8点そろわなければ、見つかった点だけで枠を決めず、同じ中心で1.5倍に広げて検出し直す。
 *   それで8点そろえば体から枠を作り直して採用、そろわなければ囲んだ四角から作った枠をそのまま使う。
 */
export async function detectInitialOrReselectFrame<
  T extends { landmarks: BodyLandmarks | null; hasAllRequiredJoints: boolean },
>(params: {
  initialCrop: Rect;
  multiplier: number;
  detect: (crop: Rect) => Promise<T>;
}): Promise<InitialPassOutcome<T>> {
  const { initialCrop, multiplier, detect } = params;
  const first = await detect(initialCrop);

  if (first.hasAllRequiredJoints && first.landmarks) {
    const refined = computeBodyCropRect(first.landmarks, multiplier);
    if (refined) {
      const second = await detect(refined);
      return { outcome: second, crop: refined, retried: false };
    }
    return { outcome: first, crop: initialCrop, retried: false };
  }

  // 8点そろわないときは、見つかった点だけで枠を決めず、同じ中心で1.5倍に広げて検出し直す
  const widerCrop = expandCropAroundCenter(
    initialCrop,
    CONFIG.CROP_RETRY_EXPAND_SCALE
  );
  const retry = await detect(widerCrop);
  if (retry.hasAllRequiredJoints && retry.landmarks) {
    const refined = computeBodyCropRect(retry.landmarks, multiplier);
    if (refined) {
      const second = await detect(refined);
      return { outcome: second, crop: refined, retried: true };
    }
    return { outcome: retry, crop: widerCrop, retried: true };
  }

  // それでも8点そろわなければ、囲んだ四角から作った枠（initialCrop）をそのまま使う
  const bestOutcome =
    countDetectedJoints(retry.landmarks) > countDetectedJoints(first.landmarks)
      ? retry
      : first;
  return { outcome: bestOutcome, crop: initialCrop, retried: true };
}

/**
 * 動画の端ではみ出した部分を黒で埋め、横3：縦4 を保ったままキャンバスへ切り抜き描画する。
 */
export function drawPaddedCropToCanvas(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  crop: Rect,
  destW: number,
  destH: number
): void {
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, destW, destH);

  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (vw <= 0 || vh <= 0 || crop.width <= 0 || crop.height <= 0) return;

  const srcX1 = Math.max(0, crop.x);
  const srcY1 = Math.max(0, crop.y);
  const srcX2 = Math.min(vw, crop.x + crop.width);
  const srcY2 = Math.min(vh, crop.y + crop.height);

  if (srcX2 <= srcX1 || srcY2 <= srcY1) return;

  const scaleX = destW / crop.width;
  const scaleY = destH / crop.height;
  const dstX = (srcX1 - crop.x) * scaleX;
  const dstY = (srcY1 - crop.y) * scaleY;
  const dstW = (srcX2 - srcX1) * scaleX;
  const dstH = (srcY2 - srcY1) * scaleY;

  ctx.drawImage(
    video,
    srcX1,
    srcY1,
    srcX2 - srcX1,
    srcY2 - srcY1,
    dstX,
    dstY,
    dstW,
    dstH
  );
}
