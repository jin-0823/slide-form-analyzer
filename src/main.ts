import "./ui/style.css";
import { mountStage2App } from "./ui/stage2View";

const app = document.querySelector<HTMLElement>("#app");
if (!app) {
  throw new Error("#app 要素が見つかりません");
}

mountStage2App(app);
