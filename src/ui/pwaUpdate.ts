import { registerSW } from "virtual:pwa-register";

export interface AppVersionInfo {
  commit: string;
  buildTime: string;
  label: string;
}

export function getAppVersionInfo(): AppVersionInfo {
  const commit =
    typeof __APP_COMMIT__ === "string" && __APP_COMMIT__ ? __APP_COMMIT__ : "dev";
  const buildTime =
    typeof __APP_BUILD_TIME__ === "string" && __APP_BUILD_TIME__
      ? __APP_BUILD_TIME__
      : "";
  const label = buildTime ? `版 ${commit}（${buildTime}）` : `版 ${commit}`;
  return { commit, buildTime, label };
}

export interface PwaUpdateState {
  updateAvailable: boolean;
  isAnalyzing: boolean;
  isUpdating: boolean;
  reloadPending: boolean;
}

export interface PwaRegistrationLike {
  update: () => Promise<unknown>;
}

export interface PwaUpdateControllerDeps {
  triggerSkipWaiting: () => Promise<void>;
  reload: () => void;
  isOnline: () => boolean;
  now?: () => number;
  minCheckIntervalMs?: number;
  onStateChange?: (state: PwaUpdateState) => void;
}

export interface PwaUpdateController {
  getState: () => PwaUpdateState;
  setRegistration: (reg: PwaRegistrationLike | undefined) => void;
  setAnalyzing: (analyzing: boolean) => void;
  onNeedRefresh: () => void;
  onNeedReload: () => void;
  applyUpdate: () => Promise<void>;
  checkForUpdate: () => Promise<boolean>;
}

/**
 * Service Worker の更新検知・適用・分析中保護を管理するコントローラ。
 * - 分析中は自動で再読み込みせず、更新ボタンの実行も止める。
 * - 圏外（offline）のときは更新確認を行わず、エラーも表示しない。
 * - IndexedDB（記録）や transformers-cache（モデル）には一切触れない。
 */
export function createPwaUpdateController(
  deps: PwaUpdateControllerDeps
): PwaUpdateController {
  const now = deps.now ?? (() => Date.now());
  const minCheckIntervalMs = deps.minCheckIntervalMs ?? 2000;

  let registration: PwaRegistrationLike | undefined;
  let checking = false;
  let lastCheckAt = -Infinity;

  const state: PwaUpdateState = {
    updateAvailable: false,
    isAnalyzing: false,
    isUpdating: false,
    reloadPending: false,
  };

  function emit(): void {
    deps.onStateChange?.({ ...state });
  }

  function setRegistration(reg: PwaRegistrationLike | undefined): void {
    registration = reg;
  }

  function setAnalyzing(analyzing: boolean): void {
    if (state.isAnalyzing === analyzing) return;
    state.isAnalyzing = analyzing;
    emit();
  }

  function onNeedRefresh(): void {
    state.updateAvailable = true;
    emit();
  }

  function onNeedReload(): void {
    if (state.isAnalyzing) {
      // 分析中は自動で再読み込みしない
      state.updateAvailable = true;
      state.reloadPending = true;
      state.isUpdating = false;
      emit();
      return;
    }
    deps.reload();
  }

  async function applyUpdate(): Promise<void> {
    if (state.isAnalyzing) {
      return;
    }
    if (state.reloadPending) {
      state.isUpdating = true;
      emit();
      deps.reload();
      return;
    }
    if (!state.updateAvailable || state.isUpdating) {
      return;
    }
    state.isUpdating = true;
    emit();
    try {
      await deps.triggerSkipWaiting();
    } catch {
      state.isUpdating = false;
      emit();
    }
  }

  async function checkForUpdate(): Promise<boolean> {
    // 圏外のときは確認せず、何も出さない
    if (!deps.isOnline()) return false;
    if (!registration) return false;
    if (checking) return false;

    const t = now();
    if (t - lastCheckAt < minCheckIntervalMs) return false;

    checking = true;
    lastCheckAt = t;
    try {
      await registration.update();
      return true;
    } catch {
      // 圏外・通信エラー時は静かに無視し、画面に何も出さない
      return false;
    } finally {
      checking = false;
    }
  }

  return {
    getState: () => ({ ...state }),
    setRegistration,
    setAnalyzing,
    onNeedRefresh,
    onNeedReload,
    applyUpdate,
    checkForUpdate,
  };
}

export interface PwaUpdaterHandle {
  setAnalyzing: (analyzing: boolean) => void;
  applyUpdate: () => Promise<void>;
  checkForUpdate: () => Promise<boolean>;
  dispose: () => void;
}

/**
 * ブラウザ上で Service Worker を登録し、
 * ページを開いたとき・画面に戻ってきたときに新しい版を確認する。
 */
export function initPwaUpdater(
  onStateChange: (state: PwaUpdateState) => void
): PwaUpdaterHandle {
  let updateSWFn: ((reloadPage?: boolean) => Promise<void>) | null = null;

  const controller = createPwaUpdateController({
    triggerSkipWaiting: async () => {
      if (updateSWFn) {
        await updateSWFn(true);
      }
    },
    reload: () => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    },
    isOnline: () =>
      typeof navigator === "undefined" ? true : navigator.onLine !== false,
    onStateChange,
  });

  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    updateSWFn = registerSW({
      immediate: true,
      onNeedRefresh() {
        controller.onNeedRefresh();
      },
      onNeedReload() {
        controller.onNeedReload();
      },
      onRegisteredSW(_swUrl, registration) {
        controller.setRegistration(registration);
        // ページを開いたときに新しい版がないか確認する
        void controller.checkForUpdate();
      },
      onRegisterError() {
        // 圏外や開発環境での登録エラーは静かに無視する
      },
    });
  }

  const handleVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      void controller.checkForUpdate();
    }
  };
  const handleFocus = () => {
    void controller.checkForUpdate();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("focus", handleFocus);
  }

  return {
    setAnalyzing: (analyzing) => controller.setAnalyzing(analyzing),
    applyUpdate: () => controller.applyUpdate(),
    checkForUpdate: () => controller.checkForUpdate(),
    dispose: () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleFocus);
      }
    },
  };
}
