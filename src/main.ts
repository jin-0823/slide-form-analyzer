import "./ui/style.css";
import { cleanupLegacyModelCache } from "./ui/offlineStatus";
import { mountStage2App } from "./ui/stage2View";

const app = document.querySelector<HTMLElement>("#app");
if (!app) {
  throw new Error("#app 要素が見つかりません");
}

void cleanupLegacyModelCache();
mountStage2App(app);
