import { CONFIG } from "../config";
import type { VitPoseDtype } from "../pose/vitpose";

/**
 * 圏外（オフライン）利用の準備状態を確認するヘルパー。
 * 以下のすべてがそろっているときだけ ready = true にする：
 * 1. Service Worker が有効（アプリ本体がキャッシュ済み）
 * 2. 使う dtype の ViTPose のモデル（.onnx）
 * 3. config.json
 * 4. preprocessor_config.json
 * 5. onnxruntime-web の .wasm と .mjs
 */
export interface OfflineReadiness {
  swReady: boolean;
  hasModel: boolean;
  hasConfig: boolean;
  hasPreprocessor: boolean;
  hasOrtWasm: boolean;
  hasOrtMjs: boolean;
  modelCached: boolean;
  ready: boolean;
}

function matchesVitPoseDtypeModel(url: string, dtype: VitPoseDtype): boolean {
  if (!url.includes("vitpose-base-simple")) return false;
  if (dtype === "fp32") {
    return /\/model\.onnx(\?|$)/.test(url);
  }
  if (dtype === "fp16") {
    return /\/model_fp16\.onnx(\?|$)/.test(url);
  }
  return /\/model_q4f16\.onnx(\?|$)/.test(url);
}

/**
 * キャッシュ内の URL 一覧から、圏外利用に必要なファイルがすべてそろっているか判定する純粋関数。
 */
export function evaluateOfflineCacheUrls(
  urls: string[],
  dtype: VitPoseDtype = CONFIG.VITPOSE_DTYPE
): Omit<OfflineReadiness, "swReady" | "ready"> {
  const hasModel = urls.some((u) => matchesVitPoseDtypeModel(u, dtype));
  const hasConfig = urls.some(
    (u) =>
      u.includes("vitpose-base-simple") && /\/config\.json(\?|$)/.test(u)
  );
  const hasPreprocessor = urls.some(
    (u) =>
      u.includes("vitpose-base-simple") &&
      /\/preprocessor_config\.json(\?|$)/.test(u)
  );
  const hasOrtWasm = urls.some((u) => /ort-wasm[^/]*\.wasm(\?|$)/.test(u));
  const hasOrtMjs = urls.some((u) => /ort-wasm[^/]*\.mjs(\?|$)/.test(u));

  const modelCached =
    hasModel && hasConfig && hasPreprocessor && hasOrtWasm && hasOrtMjs;

  return {
    hasModel,
    hasConfig,
    hasPreprocessor,
    hasOrtWasm,
    hasOrtMjs,
    modelCached,
  };
}

/**
 * 以前のバージョンで作成された二重キャッシュ（hf-models-cache）を削除する。
 * transformers.js 自身のキャッシュ（transformers-cache）は消さない。
 */
export async function cleanupLegacyModelCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete("hf-models-cache");
  } catch {
    // 無視
  }
}

/**
 * transformers-cache にある使っていないモデル（fp32 / fp16 の .onnx 等）を手動で削除する。
 * 自動では呼ばない（利用者がボタンを押したときだけ実行する）。
 */
export async function deleteUnusedModelCaches(
  keepDtype: VitPoseDtype = CONFIG.VITPOSE_DTYPE
): Promise<number> {
  if (typeof caches === "undefined") return 0;
  let deleted = 0;
  try {
    const cache = await caches.open("transformers-cache");
    const keys = await cache.keys();
    for (const req of keys) {
      const url = req.url;
      if (!url.includes("vitpose-base-simple") || !url.includes(".onnx")) {
        continue;
      }
      if (matchesVitPoseDtypeModel(url, keepDtype)) {
        continue;
      }
      const ok = await cache.delete(req);
      if (ok) deleted++;
    }
  } catch {
    // 無視
  }
  return deleted;
}

export async function checkOfflineReadiness(
  dtype: VitPoseDtype = CONFIG.VITPOSE_DTYPE
): Promise<OfflineReadiness> {
  let swReady = false;
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      swReady = Boolean(navigator.serviceWorker.controller || reg?.active);
    } catch {
      swReady = false;
    }
  }

  const urls: string[] = [];
  if (typeof caches !== "undefined") {
    try {
      const cacheNames = await caches.keys();
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        for (const req of keys) {
          urls.push(req.url);
        }
      }
    } catch {
      // 無視
    }
  }

  const evaluated = evaluateOfflineCacheUrls(urls, dtype);
  return {
    swReady,
    ...evaluated,
    ready: swReady && evaluated.modelCached,
  };
}
