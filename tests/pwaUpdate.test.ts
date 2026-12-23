import { describe, expect, it, vi } from "vitest";
import {
  createPwaUpdateController,
  getAppVersionInfo,
} from "../src/ui/pwaUpdate";

describe("PWA更新管理と版表示", () => {
  it("ビルド時に埋め込んだコミット番号と公開日時を取得できる", () => {
    const info = getAppVersionInfo();
    expect(info.commit.length).toBeGreaterThan(0);
    expect(info.buildTime.length).toBeGreaterThan(0);
    expect(info.label).toContain(info.commit);
    expect(info.label).toContain(info.buildTime);
  });

  it("新しい版が見つかったら通知状態になり、更新するボタンで切り替えを実行する", async () => {
    const triggerSkipWaiting = vi.fn(async () => {});
    const reload = vi.fn();
    const states: boolean[] = [];

    const ctrl = createPwaUpdateController({
      triggerSkipWaiting,
      reload,
      isOnline: () => true,
      onStateChange: (s) => states.push(s.updateAvailable),
    });

    expect(ctrl.getState().updateAvailable).toBe(false);
    ctrl.onNeedRefresh();
    expect(ctrl.getState().updateAvailable).toBe(true);
    expect(states[states.length - 1]).toBe(true);

    await ctrl.applyUpdate();
    expect(triggerSkipWaiting).toHaveBeenCalledTimes(1);

    // 分析中でなければ onNeedReload で再読み込みする
    ctrl.onNeedReload();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("分析中は自動で再読み込みせず、更新ボタンも実行しない", async () => {
    const triggerSkipWaiting = vi.fn(async () => {});
    const reload = vi.fn();

    const ctrl = createPwaUpdateController({
      triggerSkipWaiting,
      reload,
      isOnline: () => true,
    });

    ctrl.setAnalyzing(true);
    ctrl.onNeedRefresh();
    ctrl.onNeedReload();

    // 分析中は自動で再読み込みしない
    expect(reload).not.toHaveBeenCalled();
    expect(ctrl.getState().reloadPending).toBe(true);

    // 分析中に更新ボタンを押しても実行しない
    await ctrl.applyUpdate();
    expect(triggerSkipWaiting).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    // 分析が終わっても自動では再読み込みしない（利用者が押すまで待つ）
    ctrl.setAnalyzing(false);
    expect(reload).not.toHaveBeenCalled();

    // 利用者が更新ボタンを押したら再読み込みする
    await ctrl.applyUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("オンライン時は更新確認を実行し、圏外や通信エラー時は何も出さずに無視する", async () => {
    let online = false;
    let currentTime = 10000;
    const update = vi.fn(async () => {});

    const ctrl = createPwaUpdateController({
      triggerSkipWaiting: async () => {},
      reload: () => {},
      isOnline: () => online,
      now: () => currentTime,
      minCheckIntervalMs: 2000,
    });

    ctrl.setRegistration({ update });

    // 圏外のときは update() を呼ばない
    expect(await ctrl.checkForUpdate()).toBe(false);
    expect(update).not.toHaveBeenCalled();

    // オンラインになったら update() を呼ぶ
    online = true;
    expect(await ctrl.checkForUpdate()).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);

    // 直後の重複呼び出しは間引く
    currentTime += 500;
    expect(await ctrl.checkForUpdate()).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);

    // 画面に戻ってきたとき（間隔後）は再確認する
    currentTime += 2500;
    expect(await ctrl.checkForUpdate()).toBe(true);
    expect(update).toHaveBeenCalledTimes(2);

    // 通信失敗しても例外にならず状態も壊さない
    update.mockRejectedValueOnce(new Error("offline"));
    currentTime += 3000;
    expect(await ctrl.checkForUpdate()).toBe(false);
    expect(ctrl.getState().updateAvailable).toBe(false);
  });
});
