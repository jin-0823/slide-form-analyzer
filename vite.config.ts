import { execSync } from "node:child_process";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

function resolveCommitShortHash(): string {
  try {
    const out = execSync("git rev-parse --short HEAD", {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out;
  } catch {
    // git が使えない環境では環境変数にフォールバック
  }
  if (process.env.GITHUB_SHA) {
    return process.env.GITHUB_SHA.slice(0, 7);
  }
  return "dev";
}

function formatJstBuildTime(date: Date): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}/${get("month")}/${get("day")} ${get("hour")}:${get("minute")}`;
}

// GitHub Pages 公開時はリポジトリ名を base に設定する
// 開発時はルート "/" で動作させる
export default defineConfig(({ mode }) => {
  const base =
    mode === "development"
      ? "/"
      : process.env.VITE_BASE_PATH || "/slide-form-analyzer/";

  const commitHash = resolveCommitShortHash();
  const buildTime = formatJstBuildTime(new Date());

  return {
    base,
    define: {
      __APP_COMMIT__: JSON.stringify(commitHash),
      __APP_BUILD_TIME__: JSON.stringify(buildTime),
    },
    plugins: [
      VitePWA({
        registerType: "prompt",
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
          globPatterns: ["**/*.{js,css,html,ico,png,svg,wasm,mjs,task}"],
          // MediaPipe heavy は検証用かつ大きいので事前保存から外し、full と ort-wasm を優先保存
          globIgnores: ["**/pose_landmarker_heavy.task"],
          // 更新時に古い precache のみ整理する（transformers-cache や IndexedDB には触れない）
          cleanupOutdatedCaches: true,
        },
      }),
    ],
  };
});
