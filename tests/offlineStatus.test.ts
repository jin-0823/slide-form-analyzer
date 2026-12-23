import { describe, expect, it } from "vitest";
import { evaluateOfflineCacheUrls } from "../src/ui/offlineStatus";

const FULL_FP32_URLS = [
  "https://huggingface.co/onnx-community/vitpose-base-simple/resolve/main/onnx/model.onnx",
  "https://huggingface.co/onnx-community/vitpose-base-simple/resolve/main/config.json",
  "https://huggingface.co/onnx-community/vitpose-base-simple/resolve/main/preprocessor_config.json",
  "https://example.com/assets/ort-wasm-simd-threaded.asyncify.wasm",
  "https://example.com/assets/ort-wasm-simd-threaded.asyncify.mjs",
];

describe("圏外利用キャッシュの完全性チェック", () => {
  it("使うdtypeのonnx・config.json・preprocessor_config.json・ort .wasm/.mjsがすべて揃えば true", () => {
    const res = evaluateOfflineCacheUrls(FULL_FP32_URLS, "fp32");
    expect(res.modelCached).toBe(true);
  });

  it("1つでも欠けていれば false になる", () => {
    for (let i = 0; i < FULL_FP32_URLS.length; i++) {
      const missingOne = FULL_FP32_URLS.filter((_, idx) => idx !== i);
      const res = evaluateOfflineCacheUrls(missingOne, "fp32");
      expect(res.modelCached).toBe(false);
    }
  });

  it("fp16 しかキャッシュされていないときは fp32 判定が false になる", () => {
    const fp16Only = FULL_FP32_URLS.map((u) =>
      u.replace("/model.onnx", "/model_fp16.onnx")
    );
    expect(evaluateOfflineCacheUrls(fp16Only, "fp32").modelCached).toBe(false);
    expect(evaluateOfflineCacheUrls(fp16Only, "fp16").modelCached).toBe(true);
  });
});
