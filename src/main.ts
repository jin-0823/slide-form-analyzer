import "./ui/style.css";
import { mountStage1App } from "./ui/stage1View";

const app = document.querySelector<HTMLElement>("#app");
if (!app) {
  throw new Error("#app 要素が見つかりません");
}

mountStage1App(app);
