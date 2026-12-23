/**
 * 圏外（オフライン）利用の準備状態を確認するヘルパー。
 * - Service Worker が有効（アプリ本体＋wasm類がキャッシュ済み）
 * - Browser Cache Storage に ViTPose の ONNX モデルが保存済み
 */
export interface OfflineReadiness {
  swReady: boolean;
  modelCached: boolean;
  ready: boolean;
}

export async function checkOfflineReadiness(): Promise<OfflineReadiness> {
  let swReady = false;
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      swReady = Boolean(navigator.serviceWorker.controller || reg?.active);
    } catch {
      swReady = false;
    }
  }

  let modelCached = false;
  if (typeof caches !== "undefined") {
    try {
      const cacheNames = await caches.keys();
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        if (
          keys.some(
            (req) =>
              req.url.includes("vitpose-base-simple") &&
              req.url.includes(".onnx")
          )
        ) {
          modelCached = true;
          break;
        }
      }
    } catch {
      modelCached = false;
    }
  }

  return {
    swReady,
    modelCached,
    ready: swReady && modelCached,
  };
}
