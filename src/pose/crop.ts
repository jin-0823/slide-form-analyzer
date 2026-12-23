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
 * 4.3 (5) 切り抜きの中で、腰の中心が中央から胴の長さ以上ずれたら、
 * 別の人を拾った疑いがあるので true を返す【仮】。
 */
export function isHipDriftExceeded(
  crop: Rect,
  landmarks: BodyLandmarks,
  ratio: number = CONFIG.HIP_DRIFT_TORSO_RATIO
): boolean {
  const hipCenter = getHipCenter(landmarks);
  const shoulderCenter = getShoulderCenter(landmarks);
  if (!hipCenter || !shoulderCenter) {
    return false;
  }
  const torsoLength = distance2D(shoulderCenter, hipCenter);
  if (torsoLength <= 0) {
    return false;
  }
  const cropCenter: Point2D = {
    x: crop.x + crop.width / 2,
    y: crop.y + crop.height / 2,
  };
  const drift = distance2D(hipCenter, cropCenter);
  return drift >= torsoLength * ratio;
}

/**
 * 4.3 (4) 検出した点の広がりから、目標の切り抜き縦長さを求める。
 * 縦の長さ = max(縦の広がり, 横の広がり ÷ 0.75) × 倍率【仮】
 * 肩と足首のどちらかが欠けている場合は null を返す。
 */
function computeBodyTargetHeight(
  landmarks: BodyLandmarks,
  multiplier: number
): number | null {
  const hasUpper =
    landmarks.leftShoulder !== null || landmarks.rightShoulder !== null;
  const hasLower =
    landmarks.leftAnkle !== null || landmarks.rightAnkle !== null;
  if (!hasUpper || !hasLower) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const joint of ALL_JOINTS) {
    const pt = landmarks[joint];
    if (!pt) continue;
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const vertSpread = maxY - minY;
  const horizSpread = maxX - minX;
  const base = Math.max(vertSpread, horizSpread / CONFIG.CROP_ASPECT_RATIO);
  return base > 1 ? base * multiplier : null;
}

/**
 * 4.3 (1) 最初のコマおよび囲み直し時の2回目検出用に、検出した体から直接 3:4 切り抜き枠を作る。
 */
export function computeBodyCropRect(
  landmarks: BodyLandmarks,
  multiplier: number = CONFIG.CROP_BODY_HEIGHT_MULTIPLIER
): Rect | null {
  const hipCenter = getHipCenter(landmarks);
  const targetH = computeBodyTargetHeight(landmarks, multiplier);
  if (!hipCenter || targetH === null) return null;
  return make3By4Rect(hipCenter.x, hipCenter.y, targetH);
}

/**
 * 4.3 (4) 次のコマの切り抜き領域（横3：縦4）を求める。
 * 直前の腰の中心を中心に、縦は max(縦の広がり, 横の広がり ÷ 0.75) × 倍率、横はその 0.75 倍。
 * 大きさは前の値と平均し、急に変えない。肩と足首のどちらかが欠けたコマでは大きさを変えない。
 */
export function computeNextCropRect(
  prevCrop: Rect,
  landmarks: BodyLandmarks,
  _videoWidth: number,
  _videoHeight: number,
  multiplier: number = CONFIG.CROP_BODY_HEIGHT_MULTIPLIER
): Rect | null {
  const hipCenter = getHipCenter(landmarks);
  if (!hipCenter) {
    return null;
  }

  const prevHeight = prevCrop.height;
  const targetHeight = computeBodyTargetHeight(landmarks, multiplier);
  const nextHeight =
    targetHeight !== null ? (targetHeight + prevHeight) / 2 : prevHeight;

  return make3By4Rect(hipCenter.x, hipCenter.y, nextHeight);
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

/**
 * 必要な8部位がすべて非 null かを判定する。
 */
export function hasAllRequiredJoints(landmarks: BodyLandmarks): boolean {
  return ALL_JOINTS.every((joint) => landmarks[joint] !== null);
}
