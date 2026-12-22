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
 * 矩形を動画サイズ [0, videoWidth] x [0, videoHeight] の範囲に収める。
 */
export function clampRectToVideo(
  rect: Rect,
  videoWidth: number,
  videoHeight: number
): Rect {
  const x1 = Math.max(0, Math.min(videoWidth - 1, rect.x));
  const y1 = Math.max(0, Math.min(videoHeight - 1, rect.y));
  const x2 = Math.max(x1 + 1, Math.min(videoWidth, rect.x + rect.width));
  const y2 = Math.max(y1 + 1, Math.min(videoHeight, rect.y + rect.height));
  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
  };
}

/**
 * 4.3 (1) 最初のコマは、囲まれた四角を縦横 1.5 倍に広げて切り抜く。
 */
export function expandInitialRect(
  box: Rect,
  videoWidth: number,
  videoHeight: number,
  scale: number = CONFIG.CROP_INITIAL_SCALE
): Rect {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const width = box.width * scale;
  const height = box.height * scale;
  return clampRectToVideo(
    {
      x: cx - width / 2,
      y: cy - height / 2,
      width,
      height,
    },
    videoWidth,
    videoHeight
  );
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

/**
 * 2点の中点を返す。片方だけある場合はその点を返す。両方 null なら null。
 */
function midpointOrAvailable(
  a: Point2D | null,
  b: Point2D | null
): Point2D | null {
  if (a && b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  return a ?? b ?? null;
}

/**
 * 腰の中心を求める。
 */
export function getHipCenter(landmarks: BodyLandmarks): Point2D | null {
  return midpointOrAvailable(landmarks.leftHip, landmarks.rightHip);
}

/**
 * 肩の中心を求める。
 */
export function getShoulderCenter(landmarks: BodyLandmarks): Point2D | null {
  return midpointOrAvailable(landmarks.leftShoulder, landmarks.rightShoulder);
}

/**
 * 2点間の距離（ピクセル）を求める。
 */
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
 * 4.3 (4) 次のコマの切り抜き領域を求める。
 * 直前の腰の中心を中心に、一辺が「検出した体の縦の長さ × 2」の正方形を作る。
 * 大きさは前の値と平均し、急に変えない。
 */
export function computeNextCropRect(
  prevCrop: Rect,
  landmarks: BodyLandmarks,
  videoWidth: number,
  videoHeight: number,
  bodyHeightMultiplier: number = CONFIG.CROP_BODY_HEIGHT_MULTIPLIER
): Rect | null {
  const hipCenter = getHipCenter(landmarks);
  if (!hipCenter) {
    return null;
  }

  const prevSize = Math.max(prevCrop.width, prevCrop.height);

  // 肩と足首が両方1点以上取れているときだけ体の縦の長さを更新する
  // （足首が欠けたコマで胴だけの長さを使って切り抜き枠が急縮小するのを防ぐ）
  const hasUpper =
    landmarks.leftShoulder !== null || landmarks.rightShoulder !== null;
  const hasLower =
    landmarks.leftAnkle !== null || landmarks.rightAnkle !== null;

  let targetSize = prevSize;
  if (hasUpper && hasLower) {
    let minY = Infinity;
    let maxY = -Infinity;
    for (const joint of ALL_JOINTS) {
      const pt = landmarks[joint];
      if (pt) {
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
    }
    const bodyHeight = maxY - minY;
    if (bodyHeight > 1) {
      targetSize = bodyHeight * bodyHeightMultiplier;
    }
  }

  // 大きさは前の値と平均し、急に変えない
  const nextSize = (targetSize + prevSize) / 2;

  return clampRectToVideo(
    {
      x: hipCenter.x - nextSize / 2,
      y: hipCenter.y - nextSize / 2,
      width: nextSize,
      height: nextSize,
    },
    videoWidth,
    videoHeight
  );
}

/**
 * 必要な8部位がすべて非 null かを判定する。
 */
export function hasAllRequiredJoints(landmarks: BodyLandmarks): boolean {
  return ALL_JOINTS.every((joint) => landmarks[joint] !== null);
}
