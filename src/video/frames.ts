import type { FpsOption } from "../types";

/**
 * 開始〜終了時刻から、指定 fps 間隔のタイムスタンプ一覧を作る。
 */
export function buildFrameTimestamps(
  startSec: number,
  endSec: number,
  fps: FpsOption
): number[] {
  const step = 1 / fps;
  const times: number[] = [];
  const count = Math.floor((endSec - startSec) * fps + 1e-6) + 1;
  for (let i = 0; i < count; i++) {
    const t = startSec + i * step;
    if (t <= endSec + 1e-6) {
      times.push(Math.min(t, endSec));
    }
  }
  return times;
}

/**
 * 4.2 video.currentTime を進めて seeked イベントを待つ。
 * 再生しながらの処理は遅い端末でコマ抜けが起きるため使わない。
 */
export function seekVideo(
  video: HTMLVideoElement,
  timeSec: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }

  const clamped = Math.max(
    0,
    Math.min(
      Number.isFinite(video.duration) ? video.duration : timeSec,
      timeSec
    )
  );

  // すでに目的の時刻にあり描画準備ができている場合は即座に返す
  if (Math.abs(video.currentTime - clamped) < 1e-4 && video.readyState >= 2) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };

    const onSeeked = () => {
      cleanup();
      resolve();
    };

    const onError = () => {
      cleanup();
      reject(new Error("動画のシーク中にエラーが発生しました"));
    };

    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });

    video.currentTime = clamped;
  });
}
