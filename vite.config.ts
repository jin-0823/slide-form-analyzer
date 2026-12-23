import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

// GitHub Pages 公開時はリポジトリ名を base に設定する
// 開発時はルート "/" で動作させる
export default defineConfig(({ mode }) => {
  const base =
    mode === "development"
      ? "/"
      : process.env.VITE_BASE_PATH || "/slide-form-analyzer/";

  return {
    base,
    plugins: [
      VitePWA({
        registerType: "autoUpdate",
        includeAssets: ["icon.svg"],
        manifest: {
          name: "滑走フォーム分析",
          short_name: "滑走フォーム",
          description: "スキー動画から骨格を検出し、次に直す点を1つ示すWebアプリ",
          theme_color: "#1d4ed8",
          background_color: "#f4f6f9",
          display: "standalone",
          start_url: base,
          scope: base,
          icons: [
            {
              src: "icon.svg",
              sizes: "192x192",
              type: "image/svg+xml",
              purpose: "any",
            },
          ],
        },
        workbox: {
          // 設計書 2章: 大きい wasm / task を事前保存するため 40MB に引き上げる
          maximumFileSizeToCacheInBytes: 40 * 1024 * 1024,
          globPatterns: ["**/*.{js,css,html,ico,png,svg,wasm,task}"],
          // MediaPipe heavy は検証用かつ大きいので事前保存から外し、full と ort-wasm を優先保存
          globIgnores: ["**/pose_landmarker_heavy.task"],
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/(huggingface\.co|.*\.hf\.co)\/.*/i,
              handler: "CacheFirst",
              options: {
                cacheName: "hf-models-cache",
                cacheableResponse: {
                  statuses: [0, 200],
                },
                expiration: {
                  maxEntries: 30,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
              },
            },
          ],
        },
      }),
    ],
  };
});
