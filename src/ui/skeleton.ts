import type { BodyLandmarks, JointName, Point2D, Rect } from "../types";

export type DotSizePreset = "small" | "medium" | "large";

const RIGHT_COLOR = "#ea580c"; // 右半身：オレンジ
const LEFT_COLOR = "#2563eb"; // 左半身：青
const CENTER_COLOR = "#374151"; // 左右をつなぐ体幹（肩・腰）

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

const DOT_PRESET_SCALE: Record<DotSizePreset, number> = {
  small: 0.7,
  medium: 1.0,
  large: 1.4,
};

export interface SkeletonStyleMetrics {
  /** キャンバス座標での点の半径（px） */
  jointRadius: number;
  /** キャンバス座標での点の白いふち幅（画面上 1px 以下） */
  jointStrokeWidth: number;
  /** キャンバス座標での線の太さ（px） */
  lineWidth: number;
  /** キャンバス座標での線の白いふち幅 */
  lineHaloWidth: number;
  /** 画面上（CSS px）での点の半径 */
  screenRadiusPx: number;
}

function midpointOrAvailable(
  a: Point2D | null,
  b: Point2D | null
): Point2D | null {
  if (a && b) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return a ?? b ?? null;
}

/**
 * 胴の長さ（肩の中点〜腰の中点）をキャンバス座標で求める。
 */
export function estimateTorsoLength(
  landmarks: BodyLandmarks | null,
  fallbackCropHeight?: number
): number | null {
  if (landmarks) {
    const sh = midpointOrAvailable(
      landmarks.leftShoulder,
      landmarks.rightShoulder
    );
    const hip = midpointOrAvailable(landmarks.leftHip, landmarks.rightHip);
    if (sh && hip) {
      const len = Math.hypot(sh.x - hip.x, sh.y - hip.y);
      if (len > 1) return len;
    }
  }
  if (fallbackCropHeight && fallbackCropHeight > 1) {
    // 切り抜き枠は体高の約2倍、胴はその約22%程度
    return fallbackCropHeight * 0.22;
  }
  return null;
}

/**
 * 画面上の見た目サイズを基準に、点の半径・白ふち・線の太さを計算する。
 * - 半径は胴の長さの 6%、画面上で最小 1.5px・最大 6px（中サイズ基準）
 * - 小・中・大の倍率を反映
 * - 白いふちは画面上 1px 以下（0.8px）
 */
export function computeSkeletonStyle(params: {
  landmarks: BodyLandmarks | null;
  cropHeight?: number;
  /** キャンバス内部幅 / 画面表示幅（CSS px 換算係数） */
  canvasToScreenRatio: number;
  dotSize: DotSizePreset;
}): SkeletonStyleMetrics {
  const ratio = Math.max(0.25, params.canvasToScreenRatio);
  const torsoCanvasPx = estimateTorsoLength(
    params.landmarks,
    params.cropHeight
  );
  const torsoScreenPx =
    torsoCanvasPx !== null ? torsoCanvasPx / ratio : 50;

  // 胴の長さの 6%、最小 1.5px・最大 6px（画面上）
  const baseScreenRadius = Math.max(1.5, Math.min(6, torsoScreenPx * 0.06));
  const presetScale = DOT_PRESET_SCALE[params.dotSize];
  const screenRadiusPx = baseScreenRadius * presetScale;

  const screenJointStrokePx = Math.min(0.85, Math.max(0.5, screenRadiusPx * 0.22));
  const screenLineWidthPx = Math.max(1.0, Math.min(2.6, screenRadiusPx * 0.55));
  const screenLineHaloPx = Math.min(0.75, screenJointStrokePx);

  return {
    jointRadius: screenRadiusPx * ratio,
    jointStrokeWidth: screenJointStrokePx * ratio,
    lineWidth: screenLineWidthPx * ratio,
    lineHaloWidth: screenLineHaloPx * ratio,
    screenRadiusPx,
  };
}

/**
 * 「選手を拡大」ON時の元動画切り出し矩形を求める。
 * 選手を中心に、画面の高さの約7割（0.7）に映るサイズへ拡大し、動画境界内に収める。
 */
export function computeZoomViewRect(params: {
  landmarks: BodyLandmarks | null;
  cropRect: Rect;
  videoWidth: number;
  videoHeight: number;
  targetHeightRatio?: number;
}): Rect {
  const { landmarks, cropRect, videoWidth, videoHeight } = params;
  const targetRatio = params.targetHeightRatio ?? 0.7;

  let centerX = cropRect.x + cropRect.width / 2;
  let centerY = cropRect.y + cropRect.height / 2;
  let subjectHeight = cropRect.height * 0.5;

  if (landmarks) {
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

    if (count > 0) {
      centerX = (minX + maxX) / 2;
      centerY = (minY + maxY) / 2;
    }

    const hasUpper =
      landmarks.leftShoulder !== null || landmarks.rightShoulder !== null;
    const hasLower =
      landmarks.leftAnkle !== null || landmarks.rightAnkle !== null;
    if (hasUpper && hasLower && maxY - minY > 10) {
      subjectHeight = maxY - minY;
    }
  }

  // 選手が画面高さの7割になる切り出し高さ
  const desiredH = Math.max(80, subjectHeight / targetRatio);
  const viewH = Math.min(videoHeight, desiredH);
  const aspect = videoWidth / Math.max(1, videoHeight);
  const viewW = Math.min(videoWidth, viewH * aspect);
  const clampedH = Math.min(videoHeight, viewW / Math.max(0.01, aspect));

  let x = centerX - viewW / 2;
  let y = centerY - clampedH / 2;
  x = Math.max(0, Math.min(videoWidth - viewW, x));
  y = Math.max(0, Math.min(videoHeight - clampedH, y));

  return { x, y, width: viewW, height: clampedH };
}

/**
 * 元動画座標の骨格を、指定の表示矩形 viewRect → キャンバス座標 (canvasW × canvasH) へ変換する。
 */
export function mapLandmarksToView(
  landmarks: BodyLandmarks | null,
  viewRect: Rect,
  canvasW: number,
  canvasH: number
): BodyLandmarks | null {
  if (!landmarks || viewRect.width <= 0 || viewRect.height <= 0) return null;
  const sx = canvasW / viewRect.width;
  const sy = canvasH / viewRect.height;
  const out = {} as BodyLandmarks;
  for (const joint of ALL_JOINTS) {
    const pt = landmarks[joint];
    out[joint] = pt
      ? {
          x: (pt.x - viewRect.x) * sx,
          y: (pt.y - viewRect.y) * sy,
          visibility: pt.visibility,
        }
      : null;
  }
  return out;
}

/**
 * 元動画座標の矩形を、指定の表示矩形 viewRect → キャンバス座標へ変換する。
 */
export function mapRectToView(
  rect: Rect | null,
  viewRect: Rect,
  canvasW: number,
  canvasH: number
): Rect | null {
  if (!rect || viewRect.width <= 0 || viewRect.height <= 0) return null;
  const sx = canvasW / viewRect.width;
  const sy = canvasH / viewRect.height;
  return {
    x: (rect.x - viewRect.x) * sx,
    y: (rect.y - viewRect.y) * sy,
    width: rect.width * sx,
    height: rect.height * sy,
  };
}

/**
 * 細い線分を薄い白ふち＋半透明で描画する（重なっても両方見えるようにする）。
 */
function drawBone(
  ctx: CanvasRenderingContext2D,
  a: Point2D | null,
  b: Point2D | null,
  color: string,
  lineWidth: number,
  haloWidth: number
): void {
  if (!a || !b) return;
  ctx.lineCap = "round";

  // 細い白ふち
  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = lineWidth + haloWidth * 2;
  ctx.stroke();
  ctx.restore();

  // 半透明の本体の線
  ctx.save();
  ctx.globalAlpha = 0.72;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

/**
 * 関節点を細い白ふち（画面上1px以下）＋半透明で描画する。
 */
function drawJoint(
  ctx: CanvasRenderingContext2D,
  pt: Point2D | null,
  color: string,
  radius: number,
  strokeWidth: number
): void {
  if (!pt) return;

  ctx.save();
  ctx.globalAlpha = 0.75;
  ctx.beginPath();
  ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();

  ctx.globalAlpha = 0.85;
  ctx.lineWidth = strokeWidth;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.restore();
}

/**
 * 「右」「左」のラベルを白縁付きで描画する。
 */
function drawSideLabel(
  ctx: CanvasRenderingContext2D,
  pt: Point2D | null,
  label: string,
  color: string,
  fontSize: number,
  offsetX: number
): void {
  if (!pt) return;
  ctx.save();
  ctx.globalAlpha = 0.85;
  ctx.font = `bold ${fontSize}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const x = pt.x + offsetX;
  const y = pt.y - fontSize * 0.8;

  ctx.lineWidth = Math.max(1.5, fontSize * 0.14);
  ctx.strokeStyle = "#ffffff";
  ctx.strokeText(label, x, y);

  ctx.fillStyle = color;
  ctx.fillText(label, x, y);
  ctx.restore();
}

/**
 * 骨格と切り抜き枠をキャンバスに重ねて描画する。
 */
export function drawSkeletonOverlay(
  ctx: CanvasRenderingContext2D,
  landmarks: BodyLandmarks | null,
  cropRect: Rect | null,
  options: {
    showCrop?: boolean;
    showLabels?: boolean;
    dotSize?: DotSizePreset;
    videoWidth: number;
    videoHeight: number;
  }
): void {
  const canvas = ctx.canvas;
  const displayWidth =
    canvas && canvas.clientWidth > 0 ? canvas.clientWidth : options.videoWidth;
  const canvasToScreenRatio = options.videoWidth / Math.max(1, displayWidth);

  const style = computeSkeletonStyle({
    landmarks,
    cropHeight: cropRect?.height,
    canvasToScreenRatio,
    dotSize: options.dotSize ?? "medium",
  });

  // 切り抜き枠の描画
  if (options.showCrop && cropRect) {
    ctx.save();
    ctx.globalAlpha = 0.75;
    ctx.strokeStyle = "#10b981";
    ctx.lineWidth = Math.max(1, 1.5 * canvasToScreenRatio);
    ctx.setLineDash([6 * canvasToScreenRatio, 5 * canvasToScreenRatio]);
    ctx.strokeRect(cropRect.x, cropRect.y, cropRect.width, cropRect.height);
    ctx.restore();
  }

  if (!landmarks) return;

  const { lineWidth, lineHaloWidth, jointRadius, jointStrokeWidth } = style;

  // 左右をつなぐ体幹（肩・腰）
  drawBone(
    ctx,
    landmarks.leftShoulder,
    landmarks.rightShoulder,
    CENTER_COLOR,
    lineWidth * 0.85,
    lineHaloWidth
  );
  drawBone(
    ctx,
    landmarks.leftHip,
    landmarks.rightHip,
    CENTER_COLOR,
    lineWidth * 0.85,
    lineHaloWidth
  );

  // 右半身（肩→腰→膝→足首：オレンジ）
  drawBone(
    ctx,
    landmarks.rightShoulder,
    landmarks.rightHip,
    RIGHT_COLOR,
    lineWidth,
    lineHaloWidth
  );
  drawBone(
    ctx,
    landmarks.rightHip,
    landmarks.rightKnee,
    RIGHT_COLOR,
    lineWidth,
    lineHaloWidth
  );
  drawBone(
    ctx,
    landmarks.rightKnee,
    landmarks.rightAnkle,
    RIGHT_COLOR,
    lineWidth,
    lineHaloWidth
  );

  // 左半身（肩→腰→膝→足首：青）
  drawBone(
    ctx,
    landmarks.leftShoulder,
    landmarks.leftHip,
    LEFT_COLOR,
    lineWidth,
    lineHaloWidth
  );
  drawBone(
    ctx,
    landmarks.leftHip,
    landmarks.leftKnee,
    LEFT_COLOR,
    lineWidth,
    lineHaloWidth
  );
  drawBone(
    ctx,
    landmarks.leftKnee,
    landmarks.leftAnkle,
    LEFT_COLOR,
    lineWidth,
    lineHaloWidth
  );

  // 関節点（半透明＋細い白ふち）
  drawJoint(ctx, landmarks.rightShoulder, RIGHT_COLOR, jointRadius, jointStrokeWidth);
  drawJoint(ctx, landmarks.rightHip, RIGHT_COLOR, jointRadius, jointStrokeWidth);
  drawJoint(ctx, landmarks.rightKnee, RIGHT_COLOR, jointRadius, jointStrokeWidth);
  drawJoint(ctx, landmarks.rightAnkle, RIGHT_COLOR, jointRadius, jointStrokeWidth);

  drawJoint(ctx, landmarks.leftShoulder, LEFT_COLOR, jointRadius, jointStrokeWidth);
  drawJoint(ctx, landmarks.leftHip, LEFT_COLOR, jointRadius, jointStrokeWidth);
  drawJoint(ctx, landmarks.leftKnee, LEFT_COLOR, jointRadius, jointStrokeWidth);
  drawJoint(ctx, landmarks.leftAnkle, LEFT_COLOR, jointRadius, jointStrokeWidth);

  // 「右」「左」の文字（ONのときのみ）
  if (options.showLabels) {
    const fontSize = Math.max(10, Math.round(12 * canvasToScreenRatio));
    drawSideLabel(
      ctx,
      landmarks.rightShoulder ?? landmarks.rightHip,
      "右",
      RIGHT_COLOR,
      fontSize,
      -fontSize * 0.9
    );
    drawSideLabel(
      ctx,
      landmarks.leftShoulder ?? landmarks.leftHip,
      "左",
      LEFT_COLOR,
      fontSize,
      fontSize * 0.9
    );
  }
}

/**
 * ユーザーがドラッグ中の囲み枠を描画する。
 */
export function drawSelectionBox(
  ctx: CanvasRenderingContext2D,
  box: Rect,
  videoWidth: number,
  videoHeight: number
): void {
  const scale = Math.max(videoWidth, videoHeight) / 720;
  ctx.save();
  ctx.fillStyle = "rgba(29, 78, 216, 0.18)";
  ctx.fillRect(box.x, box.y, box.width, box.height);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = Math.max(4, Math.round(5 * scale));
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.strokeStyle = "#1d4ed8";
  ctx.lineWidth = Math.max(2, Math.round(3 * scale));
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.restore();
}
