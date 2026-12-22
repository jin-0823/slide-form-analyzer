import { defineConfig } from "vite";

// GitHub Pages 公開時はリポジトリ名を base に設定する
// 開発時はルート "/" で動作させる
export default defineConfig(({ mode }) => ({
  base:
    mode === "development"
      ? "/"
      : process.env.VITE_BASE_PATH || "/slide-form-analyzer/",
}));
