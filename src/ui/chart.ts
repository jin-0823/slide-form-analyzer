import type { FrameMetrics, Turn, ViewType } from "../types";

export interface ChartDrawOptions {
  frames: FrameMetrics[];
  turns: Turn[];
  view: ViewType;
  currentTimeSec: number;
}

/**
 * 脚の傾き（正面・後ろ）または足の前後差（真横）の時系列グラフをキャンバスに描画する。
 * null をまたいで線を結ばない。
 */
export function drawMetricsChart(
  canvas: HTMLCanvasElement,
  options: ChartDrawOptions
): { padLeft: number; padRight: number; minT: number; maxT: number } {
  const { frames, turns, view, currentTimeSec } = options;
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = Math.max(300, canvas.clientWidth || 600);
  const cssHeight = 190;
  if (
    canvas.width !== Math.round(cssWidth * dpr) ||
    canvas.height !== Math.round(cssHeight * dpr)
  ) {
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
  }

  const ctx = canvas.getContext("2d")!;
  ctx.save();
  ctx.scale(dpr, dpr);

  // 背景
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cssWidth, cssHeight);

  const padLeft = 46;
  const padRight = 14;
  const padTop = 18;
  const padBottom = 26;
  const plotW = Math.max(10, cssWidth - padLeft - padRight);
  const plotH = Math.max(10, cssHeight - padTop - padBottom);

  const minT = frames.length > 0 ? frames[0].t : 0;
  const maxT =
    frames.length > 1 ? frames[frames.length - 1].t : minT + 1;
  const spanT = Math.max(0.01, maxT - minT);

  const isSide = view === "side";
  const values = frames.map((f) => (isSide ? f.footGap : f.legLean));

  let maxAbs = isSide ? 0.5 : 30;
  for (const v of values) {
    if (v !== null && Math.abs(v) > maxAbs) {
      maxAbs = Math.abs(v);
    }
  }
  maxAbs = isSide
    ? Math.ceil(maxAbs * 10) / 10
    : Math.ceil(maxAbs / 10) * 10;

  const tToX = (t: number) => padLeft + ((t - minT) / spanT) * plotW;
  const vToY = (v: number) => padTop + ((maxAbs - v) / (2 * maxAbs)) * plotH;

  // ターン区間の帯を描画
  for (const turn of turns) {
    const x1 = Math.max(padLeft, tToX(turn.startSec));
    const x2 = Math.min(padLeft + plotW, tToX(turn.endSec));
    if (x2 <= x1) continue;
    if (!turn.measurable) {
      ctx.fillStyle = "rgba(156, 163, 175, 0.25)";
    } else if (turn.side === "right") {
      ctx.fillStyle = "rgba(217, 72, 15, 0.14)";
    } else {
      ctx.fillStyle = "rgba(25, 113, 194, 0.14)";
    }
    ctx.fillRect(x1, padTop, x2 - x1, plotH);

    // ターン向きラベル
    ctx.fillStyle = !turn.measurable
      ? "#6b7280"
      : turn.side === "right"
        ? "#c2410c"
        : "#1d4ed8";
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(
      turn.side === "right" ? "右" : "左",
      (x1 + x2) / 2,
      padTop + 12
    );
  }

  // 枠線と 0 基準線
  ctx.strokeStyle = "#e5e7eb";
  ctx.lineWidth = 1;
  ctx.strokeRect(padLeft, padTop, plotW, plotH);

  const zeroY = vToY(0);
  ctx.strokeStyle = "#9ca3af";
  ctx.beginPath();
  ctx.moveTo(padLeft, zeroY);
  ctx.lineTo(padLeft + plotW, zeroY);
  ctx.stroke();

  // Y軸目盛り
  ctx.fillStyle = "#4b5563";
  ctx.font = "11px sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const unit = isSide ? "" : "°";
  ctx.fillText(`+${maxAbs.toFixed(isSide ? 1 : 0)}${unit}`, padLeft - 5, padTop + 4);
  ctx.fillText(`0${unit}`, padLeft - 5, zeroY);
  ctx.fillText(`-${maxAbs.toFixed(isSide ? 1 : 0)}${unit}`, padLeft - 5, padTop + plotH - 4);

  // X軸ラベル
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const tickCount = 5;
  for (let i = 0; i <= tickCount; i++) {
    const t = minT + (spanT * i) / tickCount;
    const x = tToX(t);
    ctx.fillText(`${t.toFixed(1)}s`, x, padTop + plotH + 6);
  }

  // 時系列折れ線（null は飛ばして途切れさせる）
  ctx.strokeStyle = "#111827";
  ctx.lineWidth = 2;
  ctx.beginPath();
  let penDown = false;
  for (let i = 0; i < frames.length; i++) {
    const v = values[i];
    if (v === null) {
      penDown = false;
      continue;
    }
    const x = tToX(frames[i].t);
    const y = vToY(v);
    if (!penDown) {
      ctx.moveTo(x, y);
      penDown = true;
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();

  // 現在再生位置の縦線
  const curX = Math.max(padLeft, Math.min(padLeft + plotW, tToX(currentTimeSec)));
  ctx.strokeStyle = "#dc2626";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(curX, padTop);
  ctx.lineTo(curX, padTop + plotH);
  ctx.stroke();

  ctx.restore();

  return { padLeft, padRight, minT, maxT };
}
