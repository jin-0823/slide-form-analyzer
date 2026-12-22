import type { BodyLandmarks, Point2D, Rect } from "../types";

const RIGHT_COLOR = "#d9480f"; // 右半身：オレンジ赤
const LEFT_COLOR = "#1971c2"; // 左半身：青
const CENTER_COLOR = "#111827"; // 左右をつなぐ線

/**
 * 1本の線分を白縁付きで描画する（雪面やアスファルト上でも視認しやすくするため）。
 */
function drawBone(
  ctx: CanvasRenderingContext2D,
  a: Point2D | null,
  b: Point2D | null,
  color: string,
  lineWidth: number
): void {
  if (!a || !b) return;
  ctx.lineCap = "round";

  // 白い縁取り
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.lineWidth = lineWidth + 3;
  ctx.stroke();

  // 本体の線
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

/**
 * 関節点を描画する。
 */
function drawJoint(
  ctx: CanvasRenderingContext2D,
  pt: Point2D | null,
  color: string,
  radius: number
): void {
  if (!pt) return;
  ctx.beginPath();
  ctx.arc(pt.x, pt.y, radius + 1.5, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  ctx.beginPath();
  ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

/**
 * 「右」「左」のラベルを白縁付きで描画する（設計書 7章）。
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
  ctx.font = `bold ${fontSize}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const x = pt.x + offsetX;
  const y = pt.y - fontSize * 0.8;

  ctx.lineWidth = Math.max(3, fontSize * 0.2);
  ctx.strokeStyle = "#ffffff";
  ctx.strokeText(label, x, y);

  ctx.fillStyle = color;
  ctx.fillText(label, x, y);
}

/**
 * 元動画の座標系で骨格と切り抜き枠をキャンバスに重ねて描画する。
 * キャンバス解像度は元動画と同じ（videoWidth x videoHeight）を前提とする。
 */
export function drawSkeletonOverlay(
  ctx: CanvasRenderingContext2D,
  landmarks: BodyLandmarks | null,
  cropRect: Rect | null,
  options: { showCrop?: boolean; videoWidth: number; videoHeight: number }
): void {
  const scale = Math.max(options.videoWidth, options.videoHeight) / 720;
  const lineWidth = Math.max(3, Math.round(4 * scale));
  const jointRadius = Math.max(4, Math.round(5.5 * scale));
  const fontSize = Math.max(16, Math.round(22 * scale));

  // 切り抜き枠の描画
  if (options.showCrop && cropRect) {
    ctx.save();
    ctx.strokeStyle = "#10b981";
    ctx.lineWidth = Math.max(2, Math.round(2.5 * scale));
    ctx.setLineDash([8 * scale, 6 * scale]);
    ctx.strokeRect(cropRect.x, cropRect.y, cropRect.width, cropRect.height);
    ctx.restore();
  }

  if (!landmarks) return;

  // 左右をつなぐ体幹（肩・腰）
  drawBone(
    ctx,
    landmarks.leftShoulder,
    landmarks.rightShoulder,
    CENTER_COLOR,
    lineWidth
  );
  drawBone(
    ctx,
    landmarks.leftHip,
    landmarks.rightHip,
    CENTER_COLOR,
    lineWidth
  );

  // 右半身（肩→腰→膝→足首）
  drawBone(
    ctx,
    landmarks.rightShoulder,
    landmarks.rightHip,
    RIGHT_COLOR,
    lineWidth
  );
  drawBone(
    ctx,
    landmarks.rightHip,
    landmarks.rightKnee,
    RIGHT_COLOR,
    lineWidth
  );
  drawBone(
    ctx,
    landmarks.rightKnee,
    landmarks.rightAnkle,
    RIGHT_COLOR,
    lineWidth
  );

  // 左半身（肩→腰→膝→足首）
  drawBone(
    ctx,
    landmarks.leftShoulder,
    landmarks.leftHip,
    LEFT_COLOR,
    lineWidth
  );
  drawBone(
    ctx,
    landmarks.leftHip,
    landmarks.leftKnee,
    LEFT_COLOR,
    lineWidth
  );
  drawBone(
    ctx,
    landmarks.leftKnee,
    landmarks.leftAnkle,
    LEFT_COLOR,
    lineWidth
  );

  // 関節点
  drawJoint(ctx, landmarks.rightShoulder, RIGHT_COLOR, jointRadius);
  drawJoint(ctx, landmarks.rightHip, RIGHT_COLOR, jointRadius);
  drawJoint(ctx, landmarks.rightKnee, RIGHT_COLOR, jointRadius);
  drawJoint(ctx, landmarks.rightAnkle, RIGHT_COLOR, jointRadius);

  drawJoint(ctx, landmarks.leftShoulder, LEFT_COLOR, jointRadius);
  drawJoint(ctx, landmarks.leftHip, LEFT_COLOR, jointRadius);
  drawJoint(ctx, landmarks.leftKnee, LEFT_COLOR, jointRadius);
  drawJoint(ctx, landmarks.leftAnkle, LEFT_COLOR, jointRadius);

  // 「右」「左」の文字（肩・足首の近くに表示）
  drawSideLabel(
    ctx,
    landmarks.rightShoulder ?? landmarks.rightHip,
    "右",
    RIGHT_COLOR,
    fontSize,
    -fontSize * 0.7
  );
  drawSideLabel(
    ctx,
    landmarks.leftShoulder ?? landmarks.leftHip,
    "左",
    LEFT_COLOR,
    fontSize,
    fontSize * 0.7
  );
  drawSideLabel(
    ctx,
    landmarks.rightAnkle,
    "右",
    RIGHT_COLOR,
    Math.round(fontSize * 0.85),
    -fontSize * 0.7
  );
  drawSideLabel(
    ctx,
    landmarks.leftAnkle,
    "左",
    LEFT_COLOR,
    Math.round(fontSize * 0.85),
    fontSize * 0.7
  );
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
