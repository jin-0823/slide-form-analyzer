import {
  buildDailySummaryConsultationText,
  buildSingleConsultationText,
} from "../advice/prompt";
import {
  computeBaseline,
  evaluatePrevTaskProgress,
  findPreviousDifferentVideoSession,
  mergeSameDaySideSummary,
  selectAdvice,
  type BaselineSummary,
} from "../advice/rules";
import {
  buildAdvicePresentation,
  formatPrevProgressLabel,
  metricNameJa,
} from "../advice/texts";
import { fixBriefLeftRightFlips } from "../analysis/flipFix";
import { computeAllFrameMetrics, tiltDeg } from "../analysis/metrics";
import {
  buildVarianceRows,
  evaluateSmallSubjectRatio,
  evaluateViewMismatch,
} from "../analysis/quality";
import {
  cleanAndSmoothPoseFrames,
  swapLeftRightInRange,
} from "../analysis/smooth";
import {
  computeDetectionRate,
  populateTurnValues,
  summarizeDisplayOnlyMetrics,
  summarizeKneeAngles,
  summarizeTurnDurations,
  summarizeTurns,
} from "../analysis/summary";
import { detectTurns } from "../analysis/turns";
import { CONFIG } from "../config";
import {
  computeNextCropState,
  computeScaledSize,
  countDetectedJoints,
  detectInitialOrReselectFrame,
  drawPaddedCropToCanvas,
  expandCropAroundCenter,
  expandInitialRect,
  getHipCenter,
  type StrangerCheckContext,
} from "../pose/crop";
import {
  repairCarefulSegment,
  runCarefulAnalysis,
  type CarefulAnchorInput,
  type CarefulRunCache,
} from "../pose/carefulRunner";
import { PoseDetector } from "../pose/detector";
import type { VitPoseDtype } from "../pose/vitpose";
import {
  buildSessionFromResult,
  computeAgreementStats,
  deleteSessionById,
  exportSessionsToJson,
  findComparableSessions,
  getAllSessions,
  importSessionsMerge,
  parseImportedSessions,
  saveSession,
} from "../storage/db";
import type {
  Advice,
  AnalysisMode,
  BodyLandmarks,
  CaptureSettings,
  CaptureType,
  Direction,
  FpsOption,
  JointName,
  MetricId,
  MetricSummary,
  Point2D,
  PoseFrame,
  PoseModelVariant,
  Rect,
  RollRef,
  Session,
  Side,
  Stage2Result,
  Technique,
  Turn,
  ViewType,
} from "../types";
import { buildFrameTimestamps, seekVideo } from "../video/frames";
import { toLocalYmd } from "../utils/date";
import { drawMetricsChart } from "./chart";
import {
  BENCHMARK_ITEMS,
  calcTotalEstimatedMb,
  collectDeviceBenchInfo,
  evaluateSlowAnalysisWarning,
  formatBenchmarkCopyText,
  runSingleBenchmarkItem,
  type BenchmarkRowResult,
  type DeviceBenchInfo,
} from "./benchmark";
import {
  checkOfflineReadiness,
  deleteUnusedModelCaches,
} from "./offlineStatus";
import { getAppVersionInfo, initPwaUpdater } from "./pwaUpdate";
import {
  buildSessionDetailViewModel,
  sanitizeCoachNote,
  updateSessionFeedback,
} from "./sessionDetail";
import {
  computeZoomViewRect,
  drawSelectionBox,
  drawSkeletonOverlay,
  mapLandmarksToView,
  mapRectToView,
  type DotSizePreset,
} from "./skeleton";
import {
  runMobileDtypeComparisonView,
  runSkeletonVerificationView,
} from "./verifyView";

type ScreenMode =
  | "list"
  | "detail"
  | "compare"
  | "benchmark"
  | "setup"
  | "analyzing"
  | "reselect"
  | "repair"
  | "result"
  | "verify";

const STORAGE_KEY_SETTINGS = "slide-form-analyzer:lastSettings:v1";
const STORAGE_KEY_FOCUS = "slide-form-analyzer:focusMetric:v1";

function loadFocusMetric(): MetricId | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FOCUS);
    if (
      raw === "inner-lead" ||
      raw === "outer-extend" ||
      raw === "angulation" ||
      raw === "shin"
    ) {
      return raw;
    }
    return CONFIG.DEFAULT_FOCUS_METRIC;
  } catch {
    return CONFIG.DEFAULT_FOCUS_METRIC;
  }
}

function saveFocusMetric(metric: MetricId | null): void {
  try {
    if (metric === null) localStorage.removeItem(STORAGE_KEY_FOCUS);
    else localStorage.setItem(STORAGE_KEY_FOCUS, metric);
  } catch {
    // 無視
  }
}

interface SavedNonViewSettings {
  technique: Technique;
  capture: CaptureType;
  direction: Direction;
}

/**
 * 向き（view）は前回の選択を引き継がず毎回選んでもらうため、view 以外のみ保存・復元する。
 * 種目（sport）はスキー専用として内部で "ski" に固定する（データ型の sport 項目は残す）。
 */
function loadLastNonViewSettings(): SavedNonViewSettings {
  const fallback: SavedNonViewSettings = {
    technique: "carving",
    capture: "follow",
    direction: "toRight",
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SETTINGS);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SavedNonViewSettings>;
    return {
      technique:
        parsed.technique === "rail"
          ? "rail"
          : parsed.technique === "other"
            ? "other"
            : "carving",
      capture: parsed.capture === "pan" ? "pan" : "follow",
      direction: parsed.direction === "toLeft" ? "toLeft" : "toRight",
    };
  } catch {
    return fallback;
  }
}

function saveLastNonViewSettings(settings: SavedNonViewSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(settings));
  } catch {
    // プライベートモード等で保存できない場合は無視
  }
}

function fmtNum(v: number | null | undefined, digits: number, suffix = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) {
    return "測定不可";
  }
  return `${v.toFixed(digits)}${suffix}`;
}

function fmtSignedDeg(
  v: number | null | undefined,
  emptyText = "測定不可"
): string {
  if (v === null || v === undefined || !Number.isFinite(v)) {
    return emptyText;
  }
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(1)}°`;
}

/**
 * 段階2の画面全体（4.1 入力・骨格検出・5章の全指標計算・ターン編集・左右入替・ρ指定）を管理する。
 */
export function mountStage2App(root: HTMLElement): void {
  const appVersion = getAppVersionInfo();
  root.innerHTML = `
    <header class="app-header">
      <div class="app-title-wrap">
        <h1>滑走フォーム分析</h1>
        <span id="app-version" class="app-version">${appVersion.label}</span>
      </div>
      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
        <button id="btn-nav-list" type="button" style="min-height: 36px; padding: 4px 10px; font-size: 0.85rem;">
          記録一覧
        </button>
        <button id="btn-nav-compare" type="button" style="min-height: 36px; padding: 4px 10px; font-size: 0.85rem;">
          比較
        </button>
        <button id="btn-nav-benchmark" type="button" style="min-height: 36px; padding: 4px 10px; font-size: 0.85rem;">
          速さ測定
        </button>
        <span class="stage-badge">段階4：仕上げ</span>
      </div>
    </header>

    <main class="container">
      <!-- 新しい版の更新通知 -->
      <div id="update-bar" class="update-bar hidden" role="status" aria-live="polite">
        <span id="update-bar-text">新しい版があります</span>
        <button id="btn-apply-update" type="button" class="btn-primary">
          更新する
        </button>
      </div>

      <!-- 圏外利用のステータス表示（段階4） -->
      <div id="offline-bar" class="offline-bar offline-bar-pending">
        <span id="offline-bar-text">圏外利用の準備を確認しています…</span>
        <div style="display: flex; gap: 6px; flex-wrap: wrap;">
          <button id="btn-precache-model" type="button" class="hidden">
            圏外用にモデルを保存（約50MB）
          </button>
          <button id="btn-cleanup-unused-models" type="button">
            使っていないモデルを消す
          </button>
        </div>
      </div>

      <!-- 0. 一覧画面（7章・6.6） -->
      <section id="screen-list" class="hidden">
        <div class="card">
          <button id="btn-list-new" type="button" class="btn-primary btn-full" style="font-size: 1.08rem;">
            ＋ 新しく分析する
          </button>
          <div class="btn-row" style="margin-top: 8px;">
            <button id="btn-copy-daily-ai" type="button" class="btn-full">
              今日のまとめを相談（AI用コピー）
            </button>
          </div>
          <p id="daily-copy-status" class="info-text hidden"></p>
          <textarea id="daily-copy-fallback" class="coach-note hidden" readonly style="margin-top: 6px;"></textarea>
          <div class="field" style="margin-top: 12px; margin-bottom: 0;">
            <label for="select-focus-metric">今の課題（設定・初期値は「なし」）</label>
            <select id="select-focus-metric" class="focus-select">
              <option value="">なし（1.5倍優先しない）</option>
              <option value="inner-lead">① 内足の出方</option>
              <option value="outer-extend">③ 外足の伸び</option>
              <option value="angulation">④ くの字の角度</option>
              <option value="shin">⑤ すねの角度差</option>
            </select>
          </div>
        </div>

        <div id="card-agreement-stats" class="card hidden">
          <h2>アドバイスが合っている割合（6.6・10件以上）</h2>
          <div id="agreement-stats-table"></div>
        </div>

        <div class="card">
          <h2>過去の記録・バックアップ（8章）</h2>
          <div class="btn-row" style="margin-bottom: 8px;">
            <button id="btn-export-json" type="button">全記録をJSON書き出し</button>
            <label class="file-label" for="input-import-json" style="flex: 1 1 auto;">
              JSONを読み込む（追加）
            </label>
            <input id="input-import-json" class="file-input-hidden" type="file" accept="application/json,.json" />
          </div>
          <p id="json-io-status" class="info-text hidden"></p>
          <div id="session-list" class="turn-list"></div>
        </div>
      </section>

      <!-- 0.2 記録の詳細画面（7章） -->
      <section id="screen-detail" class="hidden">
        <div class="card">
          <div class="btn-row" style="margin-bottom: 10px;">
            <button id="btn-detail-back" type="button">← 一覧に戻る</button>
          </div>
          <p id="detail-meta" class="info-text" style="margin-bottom: 0;"></p>
        </div>

        <div class="advice-hero">
          <h2 id="detail-advice-headline" class="advice-headline">--</h2>
          <p id="detail-advice-reason" class="advice-reason"></p>
          <p id="detail-advice-disclaimer" class="advice-disclaimer hidden"></p>
          <p id="detail-advice-certainty" class="advice-certainty"></p>
        </div>

        <div class="card">
          <h2>最も差が出た場面</h2>
          <div id="detail-keyframe-wrap" class="hidden">
            <img id="detail-keyframe-img" class="detail-keyframe-img" alt="最も差が出た場面" />
          </div>
          <p id="detail-keyframe-empty" class="info-text hidden">
            この記録には場面の画像が保存されていません。
          </p>
        </div>

        <div class="card">
          <h2>確認・メモ・AI相談</h2>
          <div class="field">
            <label>見た目と合っていますか？</label>
            <div class="segmented-2">
              <button id="btn-detail-agree-yes" type="button">合っている</button>
              <button id="btn-detail-agree-no" type="button">合っていない</button>
            </div>
          </div>
          <div class="field" style="margin-bottom: 8px;">
            <label for="detail-coach-note">先輩やコーチに言われたこと（改行可・最大2000字）</label>
            <textarea id="detail-coach-note" class="coach-note" rows="4" maxlength="2000" placeholder="メモを入力（自動保存されます）"></textarea>
          </div>
          <p id="detail-save-status" class="info-text" style="margin-top: 4px;"></p>
          <div class="btn-row" style="margin-top: 8px;">
            <button id="btn-detail-copy-ai" type="button" class="btn-primary">
              この滑りを相談（コピー）
            </button>
          </div>
          <p id="detail-copy-status" class="info-text hidden"></p>
          <textarea id="detail-copy-fallback" class="coach-note hidden" readonly style="margin-top: 6px;"></textarea>
        </div>

        <div class="card">
          <h2>左右別の数値</h2>
          <div id="detail-summary-table" class="table-wrap"></div>
          <div id="detail-display-only-table" class="table-wrap" style="margin-top: 10px;"></div>
        </div>

        <div class="card">
          <h2>ターンの一覧</h2>
          <div id="detail-turn-list" class="turn-list"></div>
        </div>

        <div class="card">
          <h2 id="detail-chart-title">脚の傾きのグラフ</h2>
          <canvas id="detail-chart" class="metrics-chart"></canvas>
        </div>

        <div class="card">
          <div class="btn-row">
            <button id="btn-detail-delete" type="button" class="btn-danger">
              この記録を削除する
            </button>
          </div>
          <div id="detail-delete-confirm" class="inline-confirm-box hidden">
            <p>この記録を削除しますか？元に戻せません。</p>
            <div class="btn-row">
              <button id="btn-detail-delete-exec" type="button" class="btn-danger">削除する</button>
              <button id="btn-detail-delete-cancel" type="button">やめる</button>
            </div>
          </div>
        </div>
      </section>

      <!-- 0.5 比較画面（7章：同じ条件の記録を2つ選び数値を並べる） -->
      <section id="screen-compare" class="hidden">
        <div class="card">
          <h2>同じ条件の記録を比較する</h2>
          <div class="field">
            <label for="select-compare-a">記録 A</label>
            <select id="select-compare-a" class="focus-select"></select>
          </div>
          <div class="field">
            <label for="select-compare-b">記録 B（Aと同じ条件の記録のみ表示）</label>
            <select id="select-compare-b" class="focus-select"></select>
          </div>
          <p id="compare-note" class="info-text"></p>
          <div id="compare-table-wrap" class="table-wrap"></div>
        </div>
      </section>

      <!-- 0.6 この端末の速さを測る画面 -->
      <section id="screen-benchmark" class="hidden">
        <div class="card">
          <h2>この端末の速さを測る（1コマ・60秒上限）</h2>
          <p class="info-text">
            動画の1コマを使って、各モデルの読み込み時間・推論速度・8点の座標を1つずつ測ります。分析の既定モデルは変わりません。
          </p>
          <div id="bench-device-info" class="info-text" style="background: #f8fafc; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border);">
            端末情報を確認しています…
          </div>

          <div class="field" style="margin-top: 10px;">
            <label>テストに使う動画</label>
            <p id="bench-video-status" class="info-text" style="margin: 2px 0 6px 0;"></p>
            <div class="btn-row">
              <label class="file-label" for="bench-video-input" style="min-height: 40px; padding: 6px 12px; font-size: 0.88rem;">
                動画を選ぶ（未選択時・変更時）
              </label>
              <input id="bench-video-input" class="file-input-hidden" type="file" accept="video/*" />
            </div>
          </div>

          <div class="field">
            <label>測る項目を選ぶ</label>
            <div id="bench-item-list" style="display: flex; flex-direction: column; gap: 6px;">
              ${BENCHMARK_ITEMS.map(
                (item) => `
                <label style="display: flex; align-items: center; gap: 8px; font-weight: 500; cursor: pointer;">
                  <input type="checkbox" class="bench-item-check" value="${item.id}" checked style="width: 18px; height: 18px; flex: 0 0 auto;" />
                  <span>${item.label}（約${item.estimatedMb}MB）</span>
                </label>`
              ).join("")}
            </div>
            <p id="bench-total-size" class="info-text" style="font-weight: 700; margin-top: 8px;"></p>
          </div>

          <div class="btn-row">
            <button id="btn-bench-run" type="button" class="btn-primary">測定を開始する</button>
            <button id="btn-bench-stop" type="button" class="btn-danger hidden">中止する</button>
            <button id="btn-bench-copy" type="button" disabled>結果をコピー</button>
          </div>
          <p id="bench-status" class="info-text" style="margin-top: 8px;"></p>
          <p id="bench-copy-status" class="info-text hidden"></p>
          <textarea id="bench-copy-fallback" class="coach-note hidden" readonly style="margin-top: 6px;"></textarea>
          <div id="bench-results-wrap" class="table-wrap" style="margin-top: 10px;"></div>
        </div>
      </section>

      <!-- 1. 設定画面 -->
      <section id="screen-setup">
        <div class="layout-split">
          <div class="card">
            <h2>1. 動画を選んで滑走者を囲む</h2>
            <div class="btn-row">
              <label class="file-label btn-primary btn-full" for="video-file-input">
                動画ファイルを選ぶ
              </label>
              <input id="video-file-input" class="file-input-hidden" type="file" accept="video/*" />
            </div>
            <p id="video-meta" class="info-text">MP4（H.264）などの動画を選択してください。</p>
            <div id="video-error" class="error-box hidden"></div>

            <div id="setup-canvas-area" class="hidden">
              <div id="careful-anchor-bar" class="hidden" style="margin-bottom: 8px;">
                <p id="careful-anchor-label" class="info-text" style="font-weight: 700; margin: 0 0 6px 0;"></p>
                <div id="careful-anchor-pills" class="btn-row" style="gap: 4px; margin-bottom: 6px;"></div>
              </div>
              <p id="setup-canvas-hint" class="canvas-hint">最初のコマで、滑走者を指またはマウスで四角く囲んでください</p>
              <div class="stage-canvas-wrap">
                <canvas id="setup-canvas"></canvas>
              </div>
              <div class="btn-row" style="margin-top: 8px;">
                <button id="btn-setup-zoom" type="button" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">拡大（×2）</button>
                <button id="btn-anchor-prev-frame" type="button" class="hidden" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">少し前（-0.1秒）</button>
                <button id="btn-anchor-next-frame" type="button" class="hidden" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">少し後（+0.1秒）</button>
                <button id="btn-anchor-next-step" type="button" class="btn-primary hidden" style="min-height: 40px; padding: 6px 12px; font-size: 0.86rem;">次の囲みへ →</button>
                <button id="btn-clear-box" type="button" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">囲みをやり直す</button>
              </div>
            </div>
          </div>

          <div class="card">
            <h2>2. 撮影条件（4.1）と範囲</h2>

            <div class="field">
              <label>分析モード</label>
              <div class="segmented">
                <button id="btn-mode-careful" type="button">じっくり分析（正確・fp32）</button>
                <button id="btn-mode-fast" type="button">はやい分析</button>
              </div>
              <p id="mode-hint" class="info-text" style="margin: 4px 0 0 0;"></p>
            </div>

            <div class="field">
              <label>練習内容（スキー）</label>
              <div class="segmented-3">
                <button id="btn-tech-carving" type="button">カービング</button>
                <button id="btn-tech-rail" type="button">レールターン</button>
                <button id="btn-tech-other" type="button">その他</button>
              </div>
            </div>

            <div class="field">
              <label>撮り方</label>
              <div class="segmented">
                <button id="btn-cap-pan" type="button">振り撮り</button>
                <button id="btn-cap-follow" type="button">追い撮り</button>
              </div>
            </div>

            <div class="field">
              <label>見えている向き（毎回選んでください・向きが変わらない範囲のみ）</label>
              <div class="view-choice-list">
                <button id="btn-view-front" type="button">正面：滑る人の顔が見える（こちらに向かってくる）</button>
                <button id="btn-view-back" type="button">後ろ：滑る人の背中が見える（離れていく、または後ろから追う）</button>
                <button id="btn-view-side" type="button">真横：滑る人の横側が見える</button>
              </div>
            </div>

            <div id="field-direction" class="field hidden">
              <label>進む方向（真横のみ）</label>
              <div class="segmented">
                <button id="btn-dir-right" type="button">画面の右へ</button>
                <button id="btn-dir-left" type="button">画面の左へ</button>
              </div>
            </div>

            <div class="field">
              <label>開始・終了時刻（最長${CONFIG.MAX_RANGE_SEC}秒、初期値${CONFIG.DEFAULT_RANGE_SEC}秒）</label>
              <div class="range-grid">
                <div>
                  <label for="input-start-sec">開始（秒）</label>
                  <input id="input-start-sec" type="number" step="0.1" min="0" value="0" disabled />
                </div>
                <div>
                  <label for="input-end-sec">終了（秒）</label>
                  <input id="input-end-sec" type="number" step="0.1" min="0" value="10" disabled />
                </div>
              </div>
            </div>

            <div class="field">
              <label for="slider-start-sec">開始位置の調整（最初のコマが連動します）</label>
              <input id="slider-start-sec" type="range" min="0" max="10" step="0.1" value="0" disabled />
            </div>

            <div class="field">
              <label>1秒あたりのコマ数</label>
              <div class="segmented">
                <button id="btn-fps-30" type="button" class="btn-active">30コマ/秒（標準）</button>
                <button id="btn-fps-15" type="button">15コマ/秒（高速）</button>
              </div>
            </div>

            <div class="field">
              <label>切り抜き倍率（体の広がり × 倍率・横3：縦4）</label>
              <div class="btn-row">
                <button id="btn-crop-15" type="button">1.6倍</button>
                <button id="btn-crop-20" type="button" class="btn-active">1.8倍（標準）</button>
                <button id="btn-crop-25" type="button">2.2倍</button>
                <button id="btn-crop-30" type="button">2.6倍</button>
              </div>
            </div>

            <div class="field">
              <label>検出モデル</label>
              <div class="btn-row">
                <button id="btn-model-vitpose" type="button" class="btn-active">ViTPose（HF・高精度）</button>
                <button id="btn-model-full" type="button">MediaPipe full</button>
                <button id="btn-model-heavy" type="button">MediaPipe heavy</button>
              </div>
            </div>

            <details style="margin-bottom: 12px;">
              <summary style="font-weight: 700; cursor: pointer; min-height: 36px;">
                詳しい設定（モデルの型）
              </summary>
              <div class="field" style="margin-top: 8px; margin-bottom: 0;">
                <label>モデルの型（ViTPose）</label>
                <div class="segmented">
                  <button id="btn-dtype-q4f16" type="button" class="btn-active">q4f16（標準）</button>
                  <button id="btn-dtype-fp32" type="button">fp32（確認用）</button>
                </div>
              </div>
            </details>

            <button id="btn-start-analysis" type="button" class="btn-primary btn-full" disabled>
              分析を開始する
            </button>
            <p id="start-hint" class="info-text">動画を選び、滑走者を囲むと開始できます。</p>
          </div>
        </div>
      </section>

      <!-- 2. 分析中画面 -->
      <section id="screen-analyzing" class="hidden">
        <div class="card">
          <h2>骨格を検出しています…</h2>
          <p id="analyze-status" class="info-text">モデルを読み込んでいます…</p>
          <div class="progress-track">
            <div id="analyze-progress-fill" class="progress-fill"></div>
          </div>
          <div id="analyze-slow-warn" class="warn-box hidden" style="margin-top: 10px;">
            <p id="analyze-slow-text" style="margin: 0 0 8px 0; font-weight: 700;"></p>
            <div class="btn-row">
              <button id="btn-slow-continue" type="button" class="btn-primary">続ける</button>
              <button id="btn-slow-cancel" type="button" class="btn-danger">中止する</button>
            </div>
          </div>
          <div class="stage-canvas-wrap" style="margin: 10px 0;">
            <canvas id="analyze-canvas"></canvas>
          </div>
          <button id="btn-cancel-analysis" type="button" class="btn-danger btn-full">
            分析を中止する
          </button>
        </div>
      </section>

      <!-- 3. 10コマ連続未検出時の囲み直し画面 -->
      <section id="screen-reselect" class="hidden">
        <div class="card">
          <h2>滑走者を囲み直してください</h2>
          <p id="reselect-message" class="warn-box"></p>
          <div class="stage-canvas-wrap" style="margin: 10px 0;">
            <canvas id="reselect-canvas"></canvas>
          </div>
          <div class="btn-row">
            <button id="btn-resume-analysis" type="button" class="btn-primary" disabled>
              囲み直して再開する
            </button>
            <button id="btn-stop-from-reselect" type="button">
              ここまでで結果を見る
            </button>
          </div>
        </div>
      </section>

      <!-- 3.5 途切れた所の修復用囲み画面（じっくり分析） -->
      <section id="screen-repair" class="hidden">
        <div class="card">
          <h2>見えなかった場面を囲んで直す（前後1秒を再計算）</h2>
          <p id="repair-message" class="info-text"></p>
          <div class="stage-canvas-wrap" style="margin: 10px 0;">
            <canvas id="repair-canvas"></canvas>
          </div>
          <div class="btn-row" style="margin-bottom: 8px;">
            <button id="btn-repair-zoom" type="button" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">拡大（×2）</button>
            <button id="btn-repair-prev" type="button" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">少し前（-0.1秒）</button>
            <button id="btn-repair-next" type="button" style="min-height: 40px; padding: 6px 10px; font-size: 0.86rem;">少し後（+0.1秒）</button>
          </div>
          <div class="btn-row">
            <button id="btn-repair-run" type="button" class="btn-primary" disabled>
              この囲みで前後1秒を計算し直す
            </button>
            <button id="btn-repair-cancel" type="button">
              やめる
            </button>
          </div>
        </div>
      </section>

      <!-- 4. 結果画面（段階3：アドバイス最上部・動画・指標・ターン編集・確認2択・メモ） -->
      <section id="screen-result" class="hidden">
        <!-- 6.5 次に意識すること（スクロールせず見える最上部に配置） -->
        <div id="advice-hero-card" class="advice-hero">
          <h2 id="advice-headline" class="advice-headline">--</h2>
          <p id="advice-reason" class="advice-reason"></p>
          <p id="advice-disclaimer" class="advice-disclaimer hidden"></p>
          <div class="btn-row" style="margin-bottom: 6px;">
            <button id="btn-advice-jump" type="button" class="btn-primary hidden">
              最も差が出た場面を見る
            </button>
          </div>
          <p id="advice-certainty" class="advice-certainty"></p>
          <p id="advice-prev-note" class="info-text hidden" style="margin: 4px 0 0 0;"></p>
          <div id="advice-prev-progress" class="advice-progress-pill hidden"></div>
        </div>

        <div class="layout-split">
          <!-- 左カラム：動画＋グラフ -->
          <div>
            <div class="card">
              <h2>骨格を重ねた動画</h2>
              <div id="roll-pick-banner" class="warn-box hidden" style="margin-bottom: 8px;"></div>
              <div class="stage-canvas-wrap">
                <canvas id="result-canvas"></canvas>
              </div>

              <div class="legend-row">
                <span><span class="legend-dot" style="background: var(--right-color);"></span>右半身</span>
                <span><span class="legend-dot" style="background: var(--left-color);"></span>左半身</span>
              </div>

              <input id="result-seek" class="seek-slider" type="range" min="0" max="0" step="1" value="0" />
              <p id="result-frame-info" class="info-text"></p>

              <div class="btn-row" style="margin-bottom: 8px;">
                <button id="btn-prev-frame" type="button">◀ 1コマ戻す</button>
                <button id="btn-play-pause" type="button" class="btn-primary">再生</button>
                <button id="btn-next-frame" type="button">1コマ進む ▶</button>
              </div>

              <div class="btn-row">
                <button id="btn-speed-025" type="button">0.25倍</button>
                <button id="btn-speed-050" type="button" class="btn-active">0.5倍</button>
                <button id="btn-speed-100" type="button">1.0倍</button>
              </div>

              <label class="checkbox-row" style="margin-top: 8px;">
                <input id="chk-zoom-skier" type="checkbox" />
                選手を拡大（画面の高さの約7割に拡大表示）
              </label>
              <div class="field" style="margin: 6px 0;">
                <label>点の大きさ</label>
                <div class="segmented-3">
                  <button id="btn-dot-small" type="button">小</button>
                  <button id="btn-dot-medium" type="button" class="btn-active">中</button>
                  <button id="btn-dot-large" type="button">大</button>
                </div>
              </div>
              <label class="checkbox-row">
                <input id="chk-show-corrected" type="checkbox" checked />
                補正後の骨格を表示する（OFFで補正前を表示）
              </label>
              <label class="checkbox-row">
                <input id="chk-show-crop" type="checkbox" checked />
                切り抜き枠（緑の破線）を表示する
              </label>
              <label class="checkbox-row">
                <input id="chk-show-labels" type="checkbox" />
                「右」「左」の文字を表示する
              </label>
            </div>

            <div class="card">
              <h2 id="chart-title">脚の傾きの推移（クリックでその時刻へ移動）</h2>
              <canvas id="metrics-chart" class="chart-canvas"></canvas>
              <p id="chart-note" class="info-text"></p>
            </div>
          </div>

          <!-- 右カラム：向き変更・品質確認・左右別集計・ぶれ比較・ターン編集・左右入替・ρ指定・検出率 -->
          <div>
            <div class="card">
              <h2>見えている向き（再検出なしで計算し直し）</h2>
              <div class="view-choice-list">
                <button id="btn-res-view-front" type="button">正面：滑る人の顔が見える（こちらに向かってくる）</button>
                <button id="btn-res-view-back" type="button">後ろ：滑る人の背中が見える（離れていく、または後ろから追う）</button>
                <button id="btn-res-view-side" type="button">真横：滑る人の横側が見える</button>
              </div>
              <div id="res-field-direction" class="field hidden" style="margin-top: 8px; margin-bottom: 0;">
                <label>進む方向（真横のみ）</label>
                <div class="segmented">
                  <button id="btn-res-dir-right" type="button">画面の右へ</button>
                  <button id="btn-res-dir-left" type="button">画面の左へ</button>
                </div>
              </div>
            </div>

            <div class="card">
              <h2>左右別の指標（5章）</h2>
              <p id="res-view-note" class="info-text"></p>
              <div id="res-summary-table" class="table-wrap"></div>
              <div id="res-view-mismatch-warn" class="error-box hidden"></div>
              <div id="res-quality-checks" class="info-text" style="margin-top: 8px;"></div>
              <div id="res-low-warning" class="warn-box hidden"></div>

              <details style="margin-top: 10px;">
                <summary style="font-weight: 700; cursor: pointer; min-height: 36px;">
                  詳しい数値（5.12 表示だけの指標・5.13 指導員の参考値）
                </summary>
                <div id="res-display-only-table" style="margin-top: 6px;"></div>
                <div id="slope-pick-area" class="hidden" style="margin-top: 8px;">
                  <button id="btn-toggle-slope-pick" type="button" class="btn-full">
                    ⑩ 斜面の角度 θ を動画上で2点指定する
                  </button>
                  <p id="slope-deg-info" class="info-text"></p>
                </div>
                <div style="margin-top: 10px; font-size: 0.84rem; color: var(--text-muted);">
                  <strong>指導員の平均。目標値ではありません</strong>（合否や色分けには使いません）
                  <table class="metrics-table" style="font-size: 0.82rem; margin-top: 4px;">
                    <thead>
                      <tr><th>種目</th><th>項目</th><th>値</th><th>出典</th></tr>
                    </thead>
                    <tbody>
                      <tr><td>スキー大回り</td><td>外足の膝／内足の膝</td><td>141〜149°／116〜117°</td><td>Bon 2021</td></tr>
                      <tr><td>スキー小回り</td><td>外足の膝／内足の膝</td><td>138〜146°／113〜116°</td><td>Bon 2021</td></tr>
                      <tr><td>スキー</td><td>外足の伸び（③）</td><td>約1.12</td><td>上記から計算</td></tr>
                    </tbody>
                  </table>
                </div>
              </details>
            </div>

            <div class="card">
              <h2>ぶれの確認（同じ動画・範囲の3回比較）</h2>
              <p id="variance-note" class="info-text"></p>
              <div id="variance-table-wrap" class="table-wrap"></div>
              <div class="btn-row" style="margin-top: 8px;">
                <button id="btn-clear-variance" type="button">比較履歴をクリア</button>
              </div>
            </div>

            <div class="card">
              <h2>ターンの確認と修正（5.9 / 5.3）</h2>
              <p id="turn-help-text" class="info-text"></p>
              <div id="turn-list" class="turn-list"></div>

              <details style="margin-top: 10px;">
                <summary style="font-weight: 700; cursor: pointer; min-height: 36px;">
                  ＋ ターンを手動で追加する
                </summary>
                <div class="field" style="margin-top: 8px;">
                  <div class="segmented">
                    <button id="btn-add-turn-left" type="button" class="btn-active">左ターン</button>
                    <button id="btn-add-turn-right" type="button">右ターン</button>
                  </div>
                </div>
                <div class="inline-form-grid">
                  <div>
                    <label for="input-turn-start">開始（秒）</label>
                    <input id="input-turn-start" type="number" step="0.05" />
                    <button id="btn-set-turn-start" type="button" class="btn-full" style="margin-top: 4px; min-height: 40px;">現在時刻をセット</button>
                  </div>
                  <div>
                    <label for="input-turn-end">終了（秒）</label>
                    <input id="input-turn-end" type="number" step="0.05" />
                    <button id="btn-set-turn-end" type="button" class="btn-full" style="margin-top: 4px; min-height: 40px;">現在時刻をセット</button>
                  </div>
                </div>
                <button id="btn-add-turn-submit" type="button" class="btn-primary btn-full" style="margin-top: 8px;">
                  このターンを追加して再計算
                </button>
              </details>
            </div>

            <!-- 振り撮り・正面/後ろ用：カメラ傾き ρ 指定（5.8） -->
            <div id="card-roll-ref" class="card hidden">
              <h2>カメラの傾き ρ の補正（振り撮り用・5.8）</h2>
              <p class="info-text">
                画面内の本来まっすぐ立っている物（支柱・建物・標識など）の下と上をクリックして指定します。複数時刻で指定すると間を直線で結びます。
              </p>
              <button id="btn-toggle-roll-pick" type="button" class="btn-full">
                この時刻で垂直の基準線を指定する
              </button>
              <div id="roll-ref-list" style="margin-top: 8px;"></div>
            </div>

            <!-- 左右反転の自動補正と手動の左右入れ替え（4.5 / 5.3） -->
            <div class="card">
              <h2>骨格の左右反転補正と入れ替え（4.5 / 5.3）</h2>
              <p id="flip-fix-summary" class="info-text"></p>
              <div id="flip-suspect-list" class="turn-list" style="margin-bottom: 10px;"></div>
              <p class="info-text">
                左右の足が入れ替わって検出された範囲があれば、開始〜終了時刻を指定して手動で左右を反転できます。
              </p>
              <div class="inline-form-grid">
                <div>
                  <label for="input-swap-start">開始（秒）</label>
                  <input id="input-swap-start" type="number" step="0.05" />
                  <button id="btn-set-swap-start" type="button" class="btn-full" style="margin-top: 4px; min-height: 40px;">現在時刻をセット</button>
                </div>
                <div>
                  <label for="input-swap-end">終了（秒）</label>
                  <input id="input-swap-end" type="number" step="0.05" />
                  <button id="btn-set-swap-end" type="button" class="btn-full" style="margin-top: 4px; min-height: 40px;">現在時刻をセット</button>
                </div>
              </div>
              <div class="btn-row" style="margin-top: 8px;">
                <button id="btn-swap-all-range" type="button">全範囲をセット</button>
                <button id="btn-swap-apply" type="button" class="btn-primary">左右を入れ替えて再計算</button>
              </div>
            </div>

            <div class="card">
              <h2>検出率と処理時間</h2>
              <div class="metrics-grid">
                <div class="metric-box">
                  <div class="metric-label">検出率</div>
                  <div id="res-detection-rate" class="metric-value">--</div>
                  <div id="res-detection-sub" class="metric-sub"></div>
                </div>
                <div class="metric-box">
                  <div class="metric-label">処理時間</div>
                  <div id="res-elapsed" class="metric-value">--</div>
                  <div id="res-elapsed-sub" class="metric-sub"></div>
                </div>
              </div>
              <p id="res-meta" class="info-text"></p>
              <div id="res-diag-summary" class="info-text" style="font-size: 0.84rem;"></div>
              <div id="res-stranger-ranges" class="turn-item-actions" style="margin-top: 4px;"></div>
              <div id="res-missing-ranges" class="turn-item-actions" style="margin-top: 6px;"></div>
              <div id="res-diag-joints" class="info-text" style="font-size: 0.82rem;"></div>

              <div class="btn-row" style="margin-top: 12px;">
                <button id="btn-open-verify" type="button" class="btn-primary btn-full">
                  骨格の正しさを確認（20コマ・MediaPipe Full vs ViTPose）
                </button>
                <button id="btn-open-mobile-compare" type="button" class="btn-full">
                  スマホ用軽量モデル比較（ViTPose fp32 / fp16 / q4f16）
                </button>
              </div>

              <div class="btn-row" style="margin-top: 8px;">
                <button id="btn-retry-same" type="button">範囲・囲みを変えて再分析</button>
                <button id="btn-new-video" type="button">別の動画を選ぶ</button>
              </div>
            </div>

            <!-- 6.6 当たっているかを確かめる＆メモ・6.7 AIに相談 -->
            <div class="card">
              <h2>当たっているか確認・メモ・AI相談（6.6 / 6.7）</h2>
              <div class="segmented" style="margin-bottom: 10px;">
                <button id="btn-agree-yes" type="button">見た目と合っている</button>
                <button id="btn-agree-no" type="button">合っていない</button>
              </div>
              <div class="field" style="margin-bottom: 8px;">
                <label for="input-coach-note">先輩やコーチに言われたこと（改行可・最大2000字）</label>
                <textarea id="input-coach-note" class="coach-note" rows="4" maxlength="2000" placeholder="メモを入力（自動保存されます）"></textarea>
              </div>
              <p id="session-save-status" class="info-text" style="margin-top: 4px;"></p>
              <div class="btn-row" style="margin-top: 8px;">
                <button id="btn-copy-single-ai" type="button" class="btn-primary">この滑りを相談（コピー）</button>
                <button id="btn-save-keyframe-img" type="button">最も差が出た場面の画像を保存</button>
              </div>
              <p id="single-copy-status" class="info-text hidden"></p>
              <textarea id="single-copy-fallback" class="coach-note hidden" readonly style="margin-top: 6px;"></textarea>
            </div>
          </div>
        </div>
      </section>

      <!-- 5. 骨格の正しさを確認する画面（20コマ・モデル比較） -->
      <section id="screen-verify" class="hidden"></section>
    </main>
  `;

  // DOM 要素
  const offlineBar = root.querySelector<HTMLElement>("#offline-bar")!;
  const offlineBarText = root.querySelector<HTMLElement>("#offline-bar-text")!;
  const btnPrecacheModel = root.querySelector<HTMLButtonElement>("#btn-precache-model")!;
  const btnCleanupUnusedModels = root.querySelector<HTMLButtonElement>("#btn-cleanup-unused-models")!;
  const btnNavList = root.querySelector<HTMLButtonElement>("#btn-nav-list")!;
  const btnNavCompare = root.querySelector<HTMLButtonElement>("#btn-nav-compare")!;
  const btnNavBenchmark = root.querySelector<HTMLButtonElement>("#btn-nav-benchmark")!;
  const screenList = root.querySelector<HTMLElement>("#screen-list")!;
  const screenDetail = root.querySelector<HTMLElement>("#screen-detail")!;
  const screenCompare = root.querySelector<HTMLElement>("#screen-compare")!;
  const screenBenchmark = root.querySelector<HTMLElement>("#screen-benchmark")!;
  const selectCompareA = root.querySelector<HTMLSelectElement>("#select-compare-a")!;
  const selectCompareB = root.querySelector<HTMLSelectElement>("#select-compare-b")!;
  const compareNote = root.querySelector<HTMLElement>("#compare-note")!;
  const compareTableWrap = root.querySelector<HTMLElement>("#compare-table-wrap")!;
  const btnListNew = root.querySelector<HTMLButtonElement>("#btn-list-new")!;
  const btnCopyDailyAi = root.querySelector<HTMLButtonElement>("#btn-copy-daily-ai")!;
  const dailyCopyStatus = root.querySelector<HTMLElement>("#daily-copy-status")!;
  const dailyCopyFallback = root.querySelector<HTMLTextAreaElement>("#daily-copy-fallback")!;
  const selectFocusMetric = root.querySelector<HTMLSelectElement>("#select-focus-metric")!;
  const cardAgreementStats = root.querySelector<HTMLElement>("#card-agreement-stats")!;
  const agreementStatsTable = root.querySelector<HTMLElement>("#agreement-stats-table")!;
  const btnExportJson = root.querySelector<HTMLButtonElement>("#btn-export-json")!;
  const inputImportJson = root.querySelector<HTMLInputElement>("#input-import-json")!;
  const jsonIoStatus = root.querySelector<HTMLElement>("#json-io-status")!;
  const btnDetailBack = root.querySelector<HTMLButtonElement>("#btn-detail-back")!;
  const detailMeta = root.querySelector<HTMLElement>("#detail-meta")!;
  const detailAdviceHeadline = root.querySelector<HTMLElement>("#detail-advice-headline")!;
  const detailAdviceReason = root.querySelector<HTMLElement>("#detail-advice-reason")!;
  const detailAdviceDisclaimer = root.querySelector<HTMLElement>("#detail-advice-disclaimer")!;
  const detailAdviceCertainty = root.querySelector<HTMLElement>("#detail-advice-certainty")!;
  const detailKeyframeWrap = root.querySelector<HTMLElement>("#detail-keyframe-wrap")!;
  const detailKeyframeImg = root.querySelector<HTMLImageElement>("#detail-keyframe-img")!;
  const detailKeyframeEmpty = root.querySelector<HTMLElement>("#detail-keyframe-empty")!;
  const btnDetailAgreeYes = root.querySelector<HTMLButtonElement>("#btn-detail-agree-yes")!;
  const btnDetailAgreeNo = root.querySelector<HTMLButtonElement>("#btn-detail-agree-no")!;
  const detailCoachNote = root.querySelector<HTMLTextAreaElement>("#detail-coach-note")!;
  const detailSaveStatus = root.querySelector<HTMLElement>("#detail-save-status")!;
  const btnDetailCopyAi = root.querySelector<HTMLButtonElement>("#btn-detail-copy-ai")!;
  const detailCopyStatus = root.querySelector<HTMLElement>("#detail-copy-status")!;
  const detailCopyFallback = root.querySelector<HTMLTextAreaElement>("#detail-copy-fallback")!;
  const detailSummaryTable = root.querySelector<HTMLElement>("#detail-summary-table")!;
  const detailDisplayOnlyTable = root.querySelector<HTMLElement>("#detail-display-only-table")!;
  const detailTurnList = root.querySelector<HTMLElement>("#detail-turn-list")!;
  const detailChartTitle = root.querySelector<HTMLElement>("#detail-chart-title")!;
  const detailChartCanvas = root.querySelector<HTMLCanvasElement>("#detail-chart")!;
  const btnDetailDelete = root.querySelector<HTMLButtonElement>("#btn-detail-delete")!;
  const detailDeleteConfirm = root.querySelector<HTMLElement>("#detail-delete-confirm")!;
  const btnDetailDeleteExec = root.querySelector<HTMLButtonElement>("#btn-detail-delete-exec")!;
  const btnDetailDeleteCancel = root.querySelector<HTMLButtonElement>("#btn-detail-delete-cancel")!;

  const screenListRef = screenList;
  void screenListRef;

  const sessionListEl = root.querySelector<HTMLElement>("#session-list")!;

  const adviceHeadline = root.querySelector<HTMLElement>("#advice-headline")!;
  const adviceReason = root.querySelector<HTMLElement>("#advice-reason")!;
  const adviceDisclaimer = root.querySelector<HTMLElement>("#advice-disclaimer")!;
  const btnAdviceJump = root.querySelector<HTMLButtonElement>("#btn-advice-jump")!;
  const adviceCertainty = root.querySelector<HTMLElement>("#advice-certainty")!;
  const advicePrevNote = root.querySelector<HTMLElement>("#advice-prev-note")!;
  const advicePrevProgress = root.querySelector<HTMLElement>("#advice-prev-progress")!;
  const btnAgreeYes = root.querySelector<HTMLButtonElement>("#btn-agree-yes")!;
  const btnAgreeNo = root.querySelector<HTMLButtonElement>("#btn-agree-no")!;
  const inputCoachNote = root.querySelector<HTMLTextAreaElement>("#input-coach-note")!;
  const sessionSaveStatus = root.querySelector<HTMLElement>("#session-save-status")!;
  const btnCopySingleAi = root.querySelector<HTMLButtonElement>("#btn-copy-single-ai")!;
  const btnSaveKeyframeImg = root.querySelector<HTMLButtonElement>("#btn-save-keyframe-img")!;
  const singleCopyStatus = root.querySelector<HTMLElement>("#single-copy-status")!;
  const singleCopyFallback = root.querySelector<HTMLTextAreaElement>("#single-copy-fallback")!;

  const screenSetup = root.querySelector<HTMLElement>("#screen-setup")!;
  const screenAnalyzing = root.querySelector<HTMLElement>("#screen-analyzing")!;
  const screenReselect = root.querySelector<HTMLElement>("#screen-reselect")!;
  const screenRepair = root.querySelector<HTMLElement>("#screen-repair")!;
  const screenResult = root.querySelector<HTMLElement>("#screen-result")!;
  const screenVerify = root.querySelector<HTMLElement>("#screen-verify")!;

  const fileInput = root.querySelector<HTMLInputElement>("#video-file-input")!;
  const videoMeta = root.querySelector<HTMLElement>("#video-meta")!;
  const videoError = root.querySelector<HTMLElement>("#video-error")!;
  const setupCanvasArea = root.querySelector<HTMLElement>("#setup-canvas-area")!;
  const carefulAnchorBar = root.querySelector<HTMLElement>("#careful-anchor-bar")!;
  const carefulAnchorLabel = root.querySelector<HTMLElement>("#careful-anchor-label")!;
  const carefulAnchorPills = root.querySelector<HTMLElement>("#careful-anchor-pills")!;
  const setupCanvasHint = root.querySelector<HTMLElement>("#setup-canvas-hint")!;
  const setupCanvas = root.querySelector<HTMLCanvasElement>("#setup-canvas")!;
  const btnSetupZoom = root.querySelector<HTMLButtonElement>("#btn-setup-zoom")!;
  const btnAnchorPrevFrame = root.querySelector<HTMLButtonElement>("#btn-anchor-prev-frame")!;
  const btnAnchorNextFrame = root.querySelector<HTMLButtonElement>("#btn-anchor-next-frame")!;
  const btnAnchorNextStep = root.querySelector<HTMLButtonElement>("#btn-anchor-next-step")!;
  const btnClearBox = root.querySelector<HTMLButtonElement>("#btn-clear-box")!;
  const btnModeCareful = root.querySelector<HTMLButtonElement>("#btn-mode-careful")!;
  const btnModeFast = root.querySelector<HTMLButtonElement>("#btn-mode-fast")!;
  const modeHint = root.querySelector<HTMLElement>("#mode-hint")!;

  const repairMessage = root.querySelector<HTMLElement>("#repair-message")!;
  const repairCanvas = root.querySelector<HTMLCanvasElement>("#repair-canvas")!;
  const btnRepairZoom = root.querySelector<HTMLButtonElement>("#btn-repair-zoom")!;
  const btnRepairPrev = root.querySelector<HTMLButtonElement>("#btn-repair-prev")!;
  const btnRepairNext = root.querySelector<HTMLButtonElement>("#btn-repair-next")!;
  const btnRepairRun = root.querySelector<HTMLButtonElement>("#btn-repair-run")!;
  const btnRepairCancel = root.querySelector<HTMLButtonElement>("#btn-repair-cancel")!;

  const btnTechCarving = root.querySelector<HTMLButtonElement>("#btn-tech-carving")!;
  const btnTechRail = root.querySelector<HTMLButtonElement>("#btn-tech-rail")!;
  const btnTechOther = root.querySelector<HTMLButtonElement>("#btn-tech-other")!;
  const btnCapPan = root.querySelector<HTMLButtonElement>("#btn-cap-pan")!;
  const btnCapFollow = root.querySelector<HTMLButtonElement>("#btn-cap-follow")!;
  const btnViewSide = root.querySelector<HTMLButtonElement>("#btn-view-side")!;
  const btnViewFront = root.querySelector<HTMLButtonElement>("#btn-view-front")!;
  const btnViewBack = root.querySelector<HTMLButtonElement>("#btn-view-back")!;
  const fieldDirection = root.querySelector<HTMLElement>("#field-direction")!;
  const btnDirRight = root.querySelector<HTMLButtonElement>("#btn-dir-right")!;
  const btnDirLeft = root.querySelector<HTMLButtonElement>("#btn-dir-left")!;

  const inputStartSec = root.querySelector<HTMLInputElement>("#input-start-sec")!;
  const inputEndSec = root.querySelector<HTMLInputElement>("#input-end-sec")!;
  const sliderStartSec = root.querySelector<HTMLInputElement>("#slider-start-sec")!;
  const btnFps30 = root.querySelector<HTMLButtonElement>("#btn-fps-30")!;
  const btnFps15 = root.querySelector<HTMLButtonElement>("#btn-fps-15")!;
  const btnCrop15 = root.querySelector<HTMLButtonElement>("#btn-crop-15")!;
  const btnCrop20 = root.querySelector<HTMLButtonElement>("#btn-crop-20")!;
  const btnCrop25 = root.querySelector<HTMLButtonElement>("#btn-crop-25")!;
  const btnCrop30 = root.querySelector<HTMLButtonElement>("#btn-crop-30")!;
  const btnModelVitpose = root.querySelector<HTMLButtonElement>("#btn-model-vitpose")!;
  const btnModelFull = root.querySelector<HTMLButtonElement>("#btn-model-full")!;
  const btnModelHeavy = root.querySelector<HTMLButtonElement>("#btn-model-heavy")!;
  const btnDtypeQ4f16 = root.querySelector<HTMLButtonElement>("#btn-dtype-q4f16")!;
  const btnDtypeFp32 = root.querySelector<HTMLButtonElement>("#btn-dtype-fp32")!;
  const btnStartAnalysis = root.querySelector<HTMLButtonElement>("#btn-start-analysis")!;
  const startHint = root.querySelector<HTMLElement>("#start-hint")!;

  const analyzeStatus = root.querySelector<HTMLElement>("#analyze-status")!;
  const analyzeProgressFill = root.querySelector<HTMLElement>("#analyze-progress-fill")!;
  const analyzeSlowWarn = root.querySelector<HTMLElement>("#analyze-slow-warn")!;
  const analyzeSlowText = root.querySelector<HTMLElement>("#analyze-slow-text")!;
  const btnSlowContinue = root.querySelector<HTMLButtonElement>("#btn-slow-continue")!;
  const btnSlowCancel = root.querySelector<HTMLButtonElement>("#btn-slow-cancel")!;
  const analyzeCanvas = root.querySelector<HTMLCanvasElement>("#analyze-canvas")!;
  const btnCancelAnalysis = root.querySelector<HTMLButtonElement>("#btn-cancel-analysis")!;

  const benchDeviceInfoEl = root.querySelector<HTMLElement>("#bench-device-info")!;
  const benchVideoStatus = root.querySelector<HTMLElement>("#bench-video-status")!;
  const benchVideoInput = root.querySelector<HTMLInputElement>("#bench-video-input")!;
  const benchItemChecks = Array.from(
    root.querySelectorAll<HTMLInputElement>(".bench-item-check")
  );
  const benchTotalSizeEl = root.querySelector<HTMLElement>("#bench-total-size")!;
  const btnBenchRun = root.querySelector<HTMLButtonElement>("#btn-bench-run")!;
  const btnBenchStop = root.querySelector<HTMLButtonElement>("#btn-bench-stop")!;
  const btnBenchCopy = root.querySelector<HTMLButtonElement>("#btn-bench-copy")!;
  const benchStatusEl = root.querySelector<HTMLElement>("#bench-status")!;
  const benchCopyStatus = root.querySelector<HTMLElement>("#bench-copy-status")!;
  const benchCopyFallback = root.querySelector<HTMLTextAreaElement>("#bench-copy-fallback")!;
  const benchResultsWrap = root.querySelector<HTMLElement>("#bench-results-wrap")!;

  const reselectMessage = root.querySelector<HTMLElement>("#reselect-message")!;
  const reselectCanvas = root.querySelector<HTMLCanvasElement>("#reselect-canvas")!;
  const btnResumeAnalysis = root.querySelector<HTMLButtonElement>("#btn-resume-analysis")!;
  const btnStopFromReselect = root.querySelector<HTMLButtonElement>("#btn-stop-from-reselect")!;

  const rollPickBanner = root.querySelector<HTMLElement>("#roll-pick-banner")!;
  const resultCanvas = root.querySelector<HTMLCanvasElement>("#result-canvas")!;
  const resultSeek = root.querySelector<HTMLInputElement>("#result-seek")!;
  const resultFrameInfo = root.querySelector<HTMLElement>("#result-frame-info")!;
  const btnPrevFrame = root.querySelector<HTMLButtonElement>("#btn-prev-frame")!;
  const btnPlayPause = root.querySelector<HTMLButtonElement>("#btn-play-pause")!;
  const btnNextFrame = root.querySelector<HTMLButtonElement>("#btn-next-frame")!;
  const btnSpeed025 = root.querySelector<HTMLButtonElement>("#btn-speed-025")!;
  const btnSpeed050 = root.querySelector<HTMLButtonElement>("#btn-speed-050")!;
  const btnSpeed100 = root.querySelector<HTMLButtonElement>("#btn-speed-100")!;
  const chkZoomSkier = root.querySelector<HTMLInputElement>("#chk-zoom-skier")!;
  const btnDotSmall = root.querySelector<HTMLButtonElement>("#btn-dot-small")!;
  const btnDotMedium = root.querySelector<HTMLButtonElement>("#btn-dot-medium")!;
  const btnDotLarge = root.querySelector<HTMLButtonElement>("#btn-dot-large")!;
  const chkShowCorrected = root.querySelector<HTMLInputElement>("#chk-show-corrected")!;
  const chkShowCrop = root.querySelector<HTMLInputElement>("#chk-show-crop")!;
  const chkShowLabels = root.querySelector<HTMLInputElement>("#chk-show-labels")!;

  const chartTitle = root.querySelector<HTMLElement>("#chart-title")!;
  const metricsChart = root.querySelector<HTMLCanvasElement>("#metrics-chart")!;
  const chartNote = root.querySelector<HTMLElement>("#chart-note")!;

  const btnResViewFront = root.querySelector<HTMLButtonElement>("#btn-res-view-front")!;
  const btnResViewBack = root.querySelector<HTMLButtonElement>("#btn-res-view-back")!;
  const btnResViewSide = root.querySelector<HTMLButtonElement>("#btn-res-view-side")!;
  const resFieldDirection = root.querySelector<HTMLElement>("#res-field-direction")!;
  const btnResDirRight = root.querySelector<HTMLButtonElement>("#btn-res-dir-right")!;
  const btnResDirLeft = root.querySelector<HTMLButtonElement>("#btn-res-dir-left")!;

  const resViewNote = root.querySelector<HTMLElement>("#res-view-note")!;
  const resSummaryTable = root.querySelector<HTMLElement>("#res-summary-table")!;
  const resViewMismatchWarn = root.querySelector<HTMLElement>("#res-view-mismatch-warn")!;
  const resQualityChecks = root.querySelector<HTMLElement>("#res-quality-checks")!;
  const resLowWarning = root.querySelector<HTMLElement>("#res-low-warning")!;
  const resDisplayOnlyTable = root.querySelector<HTMLElement>("#res-display-only-table")!;
  const slopePickArea = root.querySelector<HTMLElement>("#slope-pick-area")!;
  const btnToggleSlopePick = root.querySelector<HTMLButtonElement>("#btn-toggle-slope-pick")!;
  const slopeDegInfo = root.querySelector<HTMLElement>("#slope-deg-info")!;

  const varianceNote = root.querySelector<HTMLElement>("#variance-note")!;
  const varianceTableWrap = root.querySelector<HTMLElement>("#variance-table-wrap")!;
  const btnClearVariance = root.querySelector<HTMLButtonElement>("#btn-clear-variance")!;

  const turnHelpText = root.querySelector<HTMLElement>("#turn-help-text")!;
  const turnListEl = root.querySelector<HTMLElement>("#turn-list")!;
  const btnAddTurnLeft = root.querySelector<HTMLButtonElement>("#btn-add-turn-left")!;
  const btnAddTurnRight = root.querySelector<HTMLButtonElement>("#btn-add-turn-right")!;
  const inputTurnStart = root.querySelector<HTMLInputElement>("#input-turn-start")!;
  const inputTurnEnd = root.querySelector<HTMLInputElement>("#input-turn-end")!;
  const btnSetTurnStart = root.querySelector<HTMLButtonElement>("#btn-set-turn-start")!;
  const btnSetTurnEnd = root.querySelector<HTMLButtonElement>("#btn-set-turn-end")!;
  const btnAddTurnSubmit = root.querySelector<HTMLButtonElement>("#btn-add-turn-submit")!;

  const cardRollRef = root.querySelector<HTMLElement>("#card-roll-ref")!;
  const btnToggleRollPick = root.querySelector<HTMLButtonElement>("#btn-toggle-roll-pick")!;
  const rollRefList = root.querySelector<HTMLElement>("#roll-ref-list")!;

  const flipFixSummaryEl = root.querySelector<HTMLElement>("#flip-fix-summary")!;
  const flipSuspectListEl = root.querySelector<HTMLElement>("#flip-suspect-list")!;
  const inputSwapStart = root.querySelector<HTMLInputElement>("#input-swap-start")!;
  const inputSwapEnd = root.querySelector<HTMLInputElement>("#input-swap-end")!;
  const btnSetSwapStart = root.querySelector<HTMLButtonElement>("#btn-set-swap-start")!;
  const btnSetSwapEnd = root.querySelector<HTMLButtonElement>("#btn-set-swap-end")!;
  const btnSwapAllRange = root.querySelector<HTMLButtonElement>("#btn-swap-all-range")!;
  const btnSwapApply = root.querySelector<HTMLButtonElement>("#btn-swap-apply")!;

  const resDetectionRate = root.querySelector<HTMLElement>("#res-detection-rate")!;
  const resDetectionSub = root.querySelector<HTMLElement>("#res-detection-sub")!;
  const resElapsed = root.querySelector<HTMLElement>("#res-elapsed")!;
  const resElapsedSub = root.querySelector<HTMLElement>("#res-elapsed-sub")!;
  const resMeta = root.querySelector<HTMLElement>("#res-meta")!;
  const resDiagSummary = root.querySelector<HTMLElement>("#res-diag-summary")!;
  const resStrangerRanges = root.querySelector<HTMLElement>("#res-stranger-ranges")!;
  const resMissingRanges = root.querySelector<HTMLElement>("#res-missing-ranges")!;
  const resDiagJoints = root.querySelector<HTMLElement>("#res-diag-joints")!;
  const btnOpenVerify = root.querySelector<HTMLButtonElement>("#btn-open-verify")!;
  const btnOpenMobileCompare = root.querySelector<HTMLButtonElement>("#btn-open-mobile-compare")!;
  const btnRetrySame = root.querySelector<HTMLButtonElement>("#btn-retry-same")!;
  const btnNewVideo = root.querySelector<HTMLButtonElement>("#btn-new-video")!;

  // 非表示の作業用 video 要素
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";

  const detector = new PoseDetector();

  // 状態（向きは前回を引き継がず毎回選んでもらうため初期値 null）
  let nonViewSettings: SavedNonViewSettings = loadLastNonViewSettings();
  let selectedView: ViewType | null = null;
  let currentObjectUrl: string | null = null;
  let videoName = "";
  let videoSize: number | undefined;
  let videoDuration = 0;
  let videoWidth = 0;
  let videoHeight = 0;
  let startSec = 0;
  let endSec: number = CONFIG.DEFAULT_RANGE_SEC;
  let fps: FpsOption = CONFIG.DEFAULT_FPS;
  let cropMultiplier: number = CONFIG.CROP_BODY_HEIGHT_MULTIPLIER;
  const isPcDevice =
    typeof window === "undefined"
      ? true
      : window.innerWidth >= 900 ||
        !(
          typeof navigator !== "undefined" &&
          navigator.maxTouchPoints > 0 &&
          window.innerWidth < 900
        );
  let analysisMode: AnalysisMode = isPcDevice ? "careful" : "fast";

  const ANCHOR_RATIOS = [0, 0.25, 0.5, 0.75, 1] as const;
  const ANCHOR_NAMES = ["最初", "1/4", "1/2", "3/4", "最後"] as const;
  let carefulAnchors: { timeSec: number; box: Rect | null }[] = ANCHOR_RATIOS.map(
    () => ({ timeSec: 0, box: null })
  );
  let activeAnchorIdx = 0;
  let setupZoomed = false;
  let lastBoxSize: { width: number; height: number } | null = null;
  let currentCarefulCache: CarefulRunCache | null = null;

  let repairTimeSec = 0;
  let repairBox: Rect | null = null;
  let repairZoomed = false;

  let modelVariant: PoseModelVariant = "vitpose";
  let vitposeDtype: VitPoseDtype = CONFIG.VITPOSE_DTYPE;
  let initialBox: Rect | null = null;
  let abortController: AbortController | null = null;

  let reselectBox: Rect | null = null;
  let reselectResolver: ((box: Rect | null) => void) | null = null;

  let currentResult: Stage2Result | null = null;
  let currentFrameIndex = 0;
  let isPlaying = false;
  let playbackSpeed = 0.5;
  let playTimerId: number | null = null;
  let isSeekingResult = false;
  let addTurnSide: Side = "left";
  let dotSize: DotSizePreset = "medium";
  let lastResultViewRect: Rect | null = null;
  let focusMetric: MetricId | null = loadFocusMetric();
  let cachedSessions: Session[] = [];
  let currentAdvice: Advice = { kind: "none" };
  let currentAgreed: boolean | null = null;
  let currentCoachNote = "";
  let currentCreatedAt = "";
  let currentBaseline: BaselineSummary | null = null;
  let currentSavedSession: Session | null = null;
  let currentKeyframeImage: string | undefined = undefined;
  let currentKeyframeTurnKey: string | null = null;
  let detailSession: Session | null = null;
  let listScrollY = 0;
  let adviceOpSeq = 0;

  async function copyTextWithFallback(
    text: string,
    statusEl: HTMLElement,
    fallbackEl: HTMLTextAreaElement
  ): Promise<void> {
    fallbackEl.classList.add("hidden");
    statusEl.classList.remove("hidden");
    try {
      await navigator.clipboard.writeText(text);
      statusEl.textContent = "コピーしました。新しいチャットに貼り付けてください";
    } catch {
      statusEl.textContent =
        "自動コピーに失敗しました。下の欄を選択してコピーしてください。";
      fallbackEl.value = text;
      fallbackEl.classList.remove("hidden");
      fallbackEl.select();
    }
  }

  selectFocusMetric.value = focusMetric ?? "";
  selectFocusMetric.addEventListener("change", () => {
    const val = selectFocusMetric.value;
    focusMetric =
      val === "inner-lead" ||
      val === "outer-extend" ||
      val === "angulation" ||
      val === "shin"
        ? val
        : null;
    saveFocusMetric(focusMetric);
  });

  // カメラ傾き ρ 指定モード（下→上の2点クリック）および斜面角 θ 指定モード
  let rollPickMode = false;
  let rollBottomPt: Point2D | null = null;
  let slopePickMode = false;
  let slopePt1: Point2D | null = null;
  let lastChartBounds = { padLeft: 46, padRight: 14, minT: 0, maxT: 1 };

  // ぶれの確認用：同じ動画・範囲の分析履歴（最大3回分）
  interface RunRecord {
    runId: number;
    key: string;
    summary: MetricSummary;
  }
  let runSeq = 0;
  let currentRunId = 0;
  let runHistory: RunRecord[] = [];

  function makeRunKey(name: string, s: number, e: number): string {
    return `${name}::${s.toFixed(1)}-${e.toFixed(1)}`;
  }

  // 撮影条件 UI の同期
  function syncSettingsUI(): void {
    btnTechCarving.classList.toggle(
      "btn-active",
      nonViewSettings.technique === "carving"
    );
    btnTechRail.classList.toggle("btn-active", nonViewSettings.technique === "rail");
    btnTechOther.classList.toggle("btn-active", nonViewSettings.technique === "other");

    btnCapPan.classList.toggle("btn-active", nonViewSettings.capture === "pan");
    btnCapFollow.classList.toggle("btn-active", nonViewSettings.capture === "follow");

    btnViewSide.classList.toggle("btn-active", selectedView === "side");
    btnViewFront.classList.toggle("btn-active", selectedView === "front");
    btnViewBack.classList.toggle("btn-active", selectedView === "back");

    fieldDirection.classList.toggle("hidden", selectedView !== "side");
    btnDirRight.classList.toggle("btn-active", nonViewSettings.direction !== "toLeft");
    btnDirLeft.classList.toggle("btn-active", nonViewSettings.direction === "toLeft");

    saveLastNonViewSettings(nonViewSettings);
    updateStartButton();
  }

  btnTechCarving.addEventListener("click", () => {
    nonViewSettings.technique = "carving" as Technique;
    syncSettingsUI();
  });
  btnTechRail.addEventListener("click", () => {
    nonViewSettings.technique = "rail" as Technique;
    syncSettingsUI();
  });
  btnTechOther.addEventListener("click", () => {
    nonViewSettings.technique = "other" as Technique;
    syncSettingsUI();
  });
  btnCapPan.addEventListener("click", () => {
    nonViewSettings.capture = "pan" as CaptureType;
    syncSettingsUI();
  });
  btnCapFollow.addEventListener("click", () => {
    nonViewSettings.capture = "follow" as CaptureType;
    syncSettingsUI();
  });
  btnViewSide.addEventListener("click", () => {
    selectedView = "side";
    syncSettingsUI();
  });
  btnViewFront.addEventListener("click", () => {
    selectedView = "front";
    syncSettingsUI();
  });
  btnViewBack.addEventListener("click", () => {
    selectedView = "back";
    syncSettingsUI();
  });
  btnDirRight.addEventListener("click", () => {
    nonViewSettings.direction = "toRight" as Direction;
    syncSettingsUI();
  });
  btnDirLeft.addEventListener("click", () => {
    nonViewSettings.direction = "toLeft" as Direction;
    syncSettingsUI();
  });
  syncSettingsUI();

  const updateBar = root.querySelector<HTMLElement>("#update-bar")!;
  const updateBarText = root.querySelector<HTMLElement>("#update-bar-text")!;
  const btnApplyUpdate = root.querySelector<HTMLButtonElement>("#btn-apply-update")!;
  const pwaUpdater = initPwaUpdater((state) => {
    updateBar.classList.toggle("hidden", !state.updateAvailable);
    if (!state.updateAvailable) return;
    if (state.isAnalyzing) {
      updateBarText.textContent = "新しい版があります（分析が終わってから更新できます）";
      btnApplyUpdate.disabled = true;
      btnApplyUpdate.textContent = "更新する";
    } else if (state.isUpdating) {
      updateBarText.textContent = "新しい版に切り替えています…";
      btnApplyUpdate.disabled = true;
      btnApplyUpdate.textContent = "更新中…";
    } else {
      updateBarText.textContent = "新しい版があります";
      btnApplyUpdate.disabled = false;
      btnApplyUpdate.textContent = "更新する";
    }
  });
  btnApplyUpdate.addEventListener("click", () => {
    void pwaUpdater.applyUpdate();
  });

  function showScreen(mode: ScreenMode): void {
    stopPlayback();
    exitRollPickMode();
    pwaUpdater.setAnalyzing(
      mode === "analyzing" || mode === "reselect" || mode === "repair"
    );
    screenList.classList.toggle("hidden", mode !== "list");
    screenDetail.classList.toggle("hidden", mode !== "detail");
    screenCompare.classList.toggle("hidden", mode !== "compare");
    screenBenchmark.classList.toggle("hidden", mode !== "benchmark");
    screenSetup.classList.toggle("hidden", mode !== "setup");
    screenAnalyzing.classList.toggle("hidden", mode !== "analyzing");
    screenReselect.classList.toggle("hidden", mode !== "reselect");
    screenRepair.classList.toggle("hidden", mode !== "repair");
    screenResult.classList.toggle("hidden", mode !== "result");
    screenVerify.classList.toggle("hidden", mode !== "verify");
  }

  function formatSessionOptionLabel(s: Session): string {
    const dt = new Date(s.createdAt).toLocaleString("ja-JP", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    const vLbl = s.view === "side" ? "真横" : s.view === "front" ? "正面" : "後ろ";
    return `${dt} ${vLbl} ${s.videoName}`;
  }

  function renderCompareTable(): void {
    const a = cachedSessions.find((s) => s.id === selectCompareA.value);
    const b = cachedSessions.find((s) => s.id === selectCompareB.value);
    if (!a || !b) {
      compareTableWrap.innerHTML = "";
      return;
    }
    const metrics: { id: MetricId; name: string; digits: number; unit: string }[] =
      a.view === "side"
        ? [{ id: "inner-lead", name: "① 内足の出方", digits: 2, unit: "" }]
        : [
            { id: "outer-extend", name: "③ 外足の伸び", digits: 2, unit: "" },
            { id: "angulation", name: "④ くの字の角度", digits: 1, unit: "°" },
            { id: "shin", name: "⑤ すねの角度差", digits: 1, unit: "°" },
          ];

    const rowsHtml = metrics
      .flatMap((m) =>
        (["left", "right"] as Side[]).map((side) => {
          const va = a.summary[m.id][side].value;
          const vb = b.summary[m.id][side].value;
          const diff =
            va !== null && vb !== null ? vb - va : null;
          const diffStr =
            diff === null
              ? "測定不可"
              : `${diff >= 0 ? "+" : ""}${diff.toFixed(m.digits)}${m.unit}`;
          return `
            <tr>
              <td>${m.name}（${side === "left" ? "左" : "右"}）</td>
              <td class="num">${fmtNum(va, m.digits, m.unit)}</td>
              <td class="num">${fmtNum(vb, m.digits, m.unit)}</td>
              <td class="num">${diffStr}</td>
            </tr>
          `;
        })
      )
      .join("");

    compareTableWrap.innerHTML = `
      <table class="metrics-table">
        <thead>
          <tr><th>指標（左右）</th><th>記録 A</th><th>記録 B</th><th>差 (B−A)</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>検出率</td>
            <td class="num">${Math.round(a.detectionRate * 100)}%</td>
            <td class="num">${Math.round(b.detectionRate * 100)}%</td>
            <td class="num">${Math.round((b.detectionRate - a.detectionRate) * 100)}%</td>
          </tr>
          ${rowsHtml}
        </tbody>
      </table>
    `;
  }

  function refreshCompareBOptions(): void {
    const a = cachedSessions.find((s) => s.id === selectCompareA.value);
    if (!a) {
      selectCompareB.innerHTML = "";
      compareNote.textContent = "記録がまだありません。";
      compareTableWrap.innerHTML = "";
      return;
    }
    const peers = findComparableSessions(cachedSessions, a);
    if (peers.length === 0) {
      selectCompareB.innerHTML = "";
      compareNote.textContent =
        "記録 A と同じ条件（種目・練習内容・撮り方・向き・モデル・dtype）の記録が他にありません。";
      compareTableWrap.innerHTML = "";
      return;
    }
    compareNote.textContent = `同じ条件の記録が ${peers.length} 件あります。`;
    selectCompareB.innerHTML = peers
      .map(
        (s) =>
          `<option value="${s.id}">${formatSessionOptionLabel(s)}</option>`
      )
      .join("");
    renderCompareTable();
  }

  async function renderCompareScreen(): Promise<void> {
    showScreen("compare");
    try {
      cachedSessions = await getAllSessions();
    } catch {
      cachedSessions = [];
    }
    if (cachedSessions.length < 2) {
      selectCompareA.innerHTML = "";
      selectCompareB.innerHTML = "";
      compareNote.textContent = "比較するには記録が 2 件以上必要です。";
      compareTableWrap.innerHTML = "";
      return;
    }
    selectCompareA.innerHTML = cachedSessions
      .map(
        (s) =>
          `<option value="${s.id}">${formatSessionOptionLabel(s)}</option>`
      )
      .join("");
    refreshCompareBOptions();
  }

  selectCompareA.addEventListener("change", refreshCompareBOptions);
  selectCompareB.addEventListener("change", renderCompareTable);
  btnNavCompare.addEventListener("click", () => {
    void renderCompareScreen();
  });

  // ── この端末の速さを測る画面 ──────────────────────────────────
  let benchDeviceInfo: DeviceBenchInfo | null = null;
  let benchRows: BenchmarkRowResult[] = [];
  let benchCancelRequested = false;

  function updateBenchSelectedTotal(): void {
    const selectedIds = benchItemChecks
      .filter((cb) => cb.checked)
      .map((cb) => cb.value);
    const totalMb = calcTotalEstimatedMb(selectedIds);
    benchTotalSizeEl.textContent = `選択中の合計容量：約 ${totalMb} MB（初回ダウンロード時）`;
    btnBenchRun.disabled = selectedIds.length === 0 || videoDuration <= 0;
  }

  function updateBenchVideoStatus(): void {
    if (videoDuration > 0 && videoName) {
      benchVideoStatus.textContent = `使用中の動画：${videoName}（${videoWidth}×${videoHeight}）`;
    } else {
      benchVideoStatus.textContent =
        "動画が未選択です。下のボタンまたは設定画面から動画を選んでください。";
    }
    updateBenchSelectedTotal();
  }

  function renderBenchResultsTable(): void {
    if (benchRows.length === 0) {
      benchResultsWrap.innerHTML = "";
      btnBenchCopy.disabled = true;
      return;
    }
    const fmtMsCell = (ms: number | null) => {
      if (ms === null || !Number.isFinite(ms)) return "-";
      return ms >= 1000 ? `${(ms / 1000).toFixed(2)}秒` : `${Math.round(ms)}ms`;
    };
    benchResultsWrap.innerHTML = `
      <table class="metrics-table">
        <thead>
          <tr>
            <th>モデル / 実行</th>
            <th>容量</th>
            <th>読み込み</th>
            <th>1回目</th>
            <th>2〜4回目平均</th>
            <th>8点の座標</th>
            <th>エラー</th>
          </tr>
        </thead>
        <tbody>
          ${benchRows
            .map(
              (r) => `
            <tr>
              <td>${r.label}</td>
              <td class="num">約${r.estimatedMb}MB</td>
              <td class="num">${fmtMsCell(r.loadMs)}</td>
              <td class="num">${fmtMsCell(r.firstRunMs)}</td>
              <td class="num">${fmtMsCell(r.avg2to4Ms)}</td>
              <td style="font-size: 0.74rem; white-space: normal; min-width: 180px;">${r.coordsText}</td>
              <td style="font-size: 0.78rem; color: var(--danger); white-space: normal;">${r.error ?? "-"}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
    `;
    btnBenchCopy.disabled = false;
  }

  async function openBenchmarkScreen(): Promise<void> {
    showScreen("benchmark");
    updateBenchVideoStatus();
    if (!benchDeviceInfo) {
      benchDeviceInfo = await collectDeviceBenchInfo();
    }
    benchDeviceInfoEl.innerHTML =
      `<strong>端末情報：</strong>` +
      `WebGPU=${benchDeviceInfo.hasWebGpu ? "あり" : "なし"} ／ ` +
      `shader-f16=${benchDeviceInfo.hasShaderF16 ? "あり" : "なし"} ／ ` +
      `GPU=${benchDeviceInfo.gpuName} ／ ` +
      `CPUスレッド数=${benchDeviceInfo.cpuThreads ?? "不明"} ／ ` +
      `crossOriginIsolated=${benchDeviceInfo.crossOriginIsolated}`;
  }

  for (const cb of benchItemChecks) {
    cb.addEventListener("change", updateBenchSelectedTotal);
  }

  benchVideoInput.addEventListener("change", () => {
    const file = benchVideoInput.files?.[0];
    if (!file) return;
    // 設定画面と同じ動画読み込み処理を利用し、読み込み後にベンチマーク画面のステータスを更新
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change"));
    setTimeout(updateBenchVideoStatus, 400);
  });

  btnNavBenchmark.addEventListener("click", () => {
    void openBenchmarkScreen();
  });

  btnBenchStop.addEventListener("click", () => {
    benchCancelRequested = true;
    benchStatusEl.textContent = "現在の項目の完了を待って中止します…";
  });

  btnBenchRun.addEventListener("click", async () => {
    if (videoDuration <= 0) return;
    const selectedIds = new Set(
      benchItemChecks.filter((cb) => cb.checked).map((cb) => cb.value)
    );
    const items = BENCHMARK_ITEMS.filter((i) => selectedIds.has(i.id));
    if (items.length === 0) return;

    if (!benchDeviceInfo) {
      benchDeviceInfo = await collectDeviceBenchInfo();
    }

    benchCancelRequested = false;
    benchRows = [];
    renderBenchResultsTable();
    btnBenchRun.disabled = true;
    btnBenchStop.classList.remove("hidden");
    benchCopyStatus.classList.add("hidden");
    benchCopyFallback.classList.add("hidden");

    try {
      const sampleTime = Math.min(videoDuration, Math.max(0, startSec));
      await seekVideo(video, sampleTime);

      const cropRect: Rect = initialBox
        ? expandInitialRect(initialBox, videoWidth, videoHeight)
        : { x: 0, y: 0, width: videoWidth, height: videoHeight };
      const scaled = computeScaledSize(
        cropRect.width,
        cropRect.height,
        CONFIG.CROP_MAX_EDGE_PX
      );
      const cropCanvas = document.createElement("canvas");
      cropCanvas.width = scaled.width;
      cropCanvas.height = scaled.height;
      const cropCtx = cropCanvas.getContext("2d")!;
      drawPaddedCropToCanvas(
        cropCtx,
        video,
        cropRect,
        scaled.width,
        scaled.height
      );

      for (let i = 0; i < items.length; i++) {
        if (benchCancelRequested) break;
        const item = items[i];
        const row = await runSingleBenchmarkItem({
          item,
          cropCanvas,
          cropRect,
          deviceInfo: benchDeviceInfo,
          timeoutMs: 60_000,
          onStatus: (msg) => {
            benchStatusEl.textContent = `[${i + 1}/${items.length}] ${msg}`;
          },
        });
        benchRows.push(row);
        renderBenchResultsTable();
      }

      benchStatusEl.textContent = benchCancelRequested
        ? "測定を中止しました。"
        : "測定が完了しました。";
    } catch (err) {
      benchStatusEl.textContent = `測定中にエラーが発生しました: ${
        err instanceof Error ? err.message : String(err)
      }`;
    } finally {
      btnBenchStop.classList.add("hidden");
      updateBenchSelectedTotal();
    }
  });

  btnBenchCopy.addEventListener("click", () => {
    if (!benchDeviceInfo || benchRows.length === 0) return;
    const text = formatBenchmarkCopyText(benchDeviceInfo, benchRows);
    void copyTextWithFallback(text, benchCopyStatus, benchCopyFallback);
  });

  async function renderSessionListScreen(): Promise<void> {
    showScreen("list");
    try {
      cachedSessions = await getAllSessions();
    } catch {
      cachedSessions = [];
    }

    // 6.6 10件たまったらIDごとの「合っている」割合を表示
    const agree = computeAgreementStats(cachedSessions);
    if (agree.totalReviewed >= 10 && agree.stats.length > 0) {
      cardAgreementStats.classList.remove("hidden");
      agreementStatsTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>指標</th><th>合っている割合</th><th>件数</th></tr></thead>
          <tbody>
            ${agree.stats
              .map(
                (st) => `
              <tr>
                <td>${metricNameJa(st.metric)}</td>
                <td class="num">${Math.round(st.rate * 100)}%</td>
                <td class="num">${st.agreedCount} / ${st.total}</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      `;
    } else {
      cardAgreementStats.classList.add("hidden");
    }

    if (cachedSessions.length === 0) {
      sessionListEl.innerHTML = `<p class="info-text">まだ保存された記録はありません。「新しく分析する」から始めてください。</p>`;
      return;
    }

    sessionListEl.innerHTML = cachedSessions
      .map((s) => {
        const dt = new Date(s.createdAt).toLocaleString("ja-JP", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        });
        const pres = buildAdvicePresentation({
          advice: s.advice,
          technique: s.technique,
          view: s.view,
          summary: s.summary,
          detectionRate: s.detectionRate,
        });
        const agreeTxt =
          s.agreed === true
            ? "合っている"
            : s.agreed === false
              ? "合っていない"
              : "未確認";
        return `
          <div class="session-item" data-session-id="${s.id}">
            <div class="session-item-top">
              <strong>${dt} ・ スキー（${s.view === "side" ? "真横" : s.view === "front" ? "正面" : "後ろ"}）</strong>
              <span class="verify-pill">${agreeTxt}</span>
            </div>
            <div style="font-weight: 700; color: #1e3a8a;">${pres.headline}</div>
            <div class="info-text" style="margin: 0;">${s.videoName} ・ 検出率${Math.round(
              s.detectionRate * 100
            )}%${s.coachNote ? ` ・ メモ: ${s.coachNote.replace(/\s+/g, " ").slice(0, 30)}` : ""}</div>
            <div class="turn-item-actions">
              <button type="button" class="btn-primary" data-open-detail="${s.id}">詳しく見る</button>
              <button type="button" data-ask-del="${s.id}">削除</button>
            </div>
            <div class="inline-confirm-box hidden" data-del-box="${s.id}">
              <p>この記録を削除しますか？元に戻せません。</p>
              <div class="btn-row">
                <button type="button" class="btn-danger" data-exec-del="${s.id}">削除する</button>
                <button type="button" data-cancel-del="${s.id}">やめる</button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderDetailScreen(session: Session): void {
    detailSession = session;
    showScreen("detail");
    window.scrollTo(0, 0);

    const vm = buildSessionDetailViewModel(session);
    detailMeta.textContent = `${vm.dateTimeText} ・ ${vm.viewLabel} ・ ${session.videoName} ・ 範囲 ${vm.rangeText} ・ 検出率 ${vm.detectionRateText} ・ ${vm.modelText}`;

    // 保存されたアドバイスをそのまま表示（選び直さない）
    detailAdviceHeadline.textContent = vm.advicePres.headline;
    detailAdviceReason.textContent = vm.advicePres.reason;
    if (vm.advicePres.disclaimer) {
      detailAdviceDisclaimer.textContent = vm.advicePres.disclaimer;
      detailAdviceDisclaimer.classList.remove("hidden");
    } else {
      detailAdviceDisclaimer.textContent = "";
      detailAdviceDisclaimer.classList.add("hidden");
    }
    detailAdviceCertainty.textContent = vm.advicePres.certainty;

    // 場面の画像
    if (vm.hasKeyframeImage && session.keyframeImage) {
      detailKeyframeImg.src = session.keyframeImage;
      detailKeyframeWrap.classList.remove("hidden");
      detailKeyframeEmpty.classList.add("hidden");
    } else {
      detailKeyframeImg.removeAttribute("src");
      detailKeyframeWrap.classList.add("hidden");
      detailKeyframeEmpty.classList.remove("hidden");
    }

    // 確認・メモ
    btnDetailAgreeYes.classList.toggle("btn-active", session.agreed === true);
    btnDetailAgreeNo.classList.toggle("btn-active", session.agreed === false);
    detailCoachNote.value = session.coachNote ?? "";
    detailSaveStatus.textContent = "";
    detailCopyStatus.classList.add("hidden");
    detailCopyFallback.classList.add("hidden");
    detailDeleteConfirm.classList.add("hidden");

    // 左右別の数値
    const isSide = session.view === "side";
    const sDur = vm.turnDurationSummary;
    if (isSide) {
      const sLead = session.summary["inner-lead"];
      const sKnee = vm.kneeSummary;
      detailSummaryTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>指標</th><th>左ターン</th><th>右ターン</th></tr></thead>
          <tbody>
            <tr>
              <td>① 内足の出方</td>
              <td class="num">${fmtNum(sLead.left.value, 2)} <small>(${sLead.left.turns}T)</small></td>
              <td class="num">${fmtNum(sLead.right.value, 2)} <small>(${sLead.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>② 膝の角度（左膝／右膝）</td>
              <td class="num">${fmtNum(sKnee.left.value, 0, "°")} <small>(${sKnee.left.turns}T)</small></td>
              <td class="num">${fmtNum(sKnee.right.value, 0, "°")} <small>(${sKnee.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>⑦ ターンの長さ</td>
              <td class="num">${fmtNum(sDur.left.value, 2, "秒")} <small>(${sDur.left.turns}T)</small></td>
              <td class="num">${fmtNum(sDur.right.value, 2, "秒")} <small>(${sDur.right.turns}T)</small></td>
            </tr>
          </tbody>
        </table>
      `;
      const dOnly = vm.displayOnly;
      detailDisplayOnlyTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>表示だけの指標（5.12）</th><th>左ターン</th><th>右ターン</th></tr></thead>
          <tbody>
            <tr>
              <td>⑧ 腰に対する足のずれ</td>
              <td class="num">${fmtNum(dOnly.footVsHip.left.value, 2)}</td>
              <td class="num">${fmtNum(dOnly.footVsHip.right.value, 2)}</td>
            </tr>
            <tr>
              <td>⑨ 左右の膝の差（外膝−内膝）</td>
              <td class="num">${fmtNum(dOnly.kneeDiff.left.value, 1, "°")}</td>
              <td class="num">${fmtNum(dOnly.kneeDiff.right.value, 1, "°")}</td>
            </tr>
            <tr>
              <td>⑩ 前後の位置（斜面補正）</td>
              <td class="num">${fmtNum(dOnly.foreAft.left.value, 2)}</td>
              <td class="num">${fmtNum(dOnly.foreAft.right.value, 2)}</td>
            </tr>
          </tbody>
        </table>
      `;
    } else {
      const sOuter = session.summary["outer-extend"];
      const sAng = session.summary.angulation;
      const sShin = session.summary.shin;
      detailSummaryTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>指標</th><th>左ターン</th><th>右ターン</th></tr></thead>
          <tbody>
            <tr>
              <td>③ 外足の伸び</td>
              <td class="num">${fmtNum(sOuter.left.value, 2)} <small>(${sOuter.left.turns}T)</small></td>
              <td class="num">${fmtNum(sOuter.right.value, 2)} <small>(${sOuter.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>④ くの字の角度</td>
              <td class="num">${fmtNum(sAng.left.value, 1, "°")} <small>(${sAng.left.turns}T)</small></td>
              <td class="num">${fmtNum(sAng.right.value, 1, "°")} <small>(${sAng.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>⑤ すねの角度差</td>
              <td class="num">${fmtNum(sShin.left.value, 1, "°")} <small>(${sShin.left.turns}T)</small></td>
              <td class="num">${fmtNum(sShin.right.value, 1, "°")} <small>(${sShin.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>⑦ ターンの長さ</td>
              <td class="num">${fmtNum(sDur.left.value, 2, "秒")} <small>(${sDur.left.turns}T)</small></td>
              <td class="num">${fmtNum(sDur.right.value, 2, "秒")} <small>(${sDur.right.turns}T)</small></td>
            </tr>
          </tbody>
        </table>
      `;
      const dOnly = vm.displayOnly;
      const shoulderEmptyText = vm.hasShoulderTiltData ? "測定不可" : "記録なし";
      detailDisplayOnlyTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>表示だけの指標（5.12）</th><th>左ターン</th><th>右ターン</th></tr></thead>
          <tbody>
            <tr>
              <td>⑫ 肩の傾き（正＝内側が下がる）</td>
              <td class="num">${fmtSignedDeg(dOnly.shoulderTilt.left.value, shoulderEmptyText)}${
                vm.hasShoulderTiltData
                  ? ` <small>(${dOnly.shoulderTilt.left.turns}T)</small>`
                  : ""
              }</td>
              <td class="num">${fmtSignedDeg(dOnly.shoulderTilt.right.value, shoulderEmptyText)}${
                vm.hasShoulderTiltData
                  ? ` <small>(${dOnly.shoulderTilt.right.turns}T)</small>`
                  : ""
              }</td>
            </tr>
            <tr>
              <td>⑫ 肩の傾き（左右の平均）</td>
              <td class="num" colspan="2">${fmtSignedDeg(dOnly.shoulderTilt.avg, shoulderEmptyText)}</td>
            </tr>
            <tr>
              <td>⑪ リズムのばらつき（4ターン以上）</td>
              <td class="num" colspan="2">${fmtNum(dOnly.rhythmCV, 2)}</td>
            </tr>
          </tbody>
        </table>
        <p class="info-text" style="margin-top: 6px;">
          カメラが傾くと左右に逆向きの差が出ます。平均はその影響を受けにくい値です
        </p>
      `;
    }

    // ターンの一覧
    const turns = Array.isArray(session.turns) ? session.turns : [];
    if (turns.length === 0) {
      detailTurnList.innerHTML = `<p class="info-text">ターンがありません。</p>`;
    } else {
      const shoulderEmpty = vm.hasShoulderTiltData ? "測定不可" : "記録なし";
      detailTurnList.innerHTML = turns
        .map((turn, idx) => {
          const badgeClass = !turn.measurable
            ? "turn-badge-muted"
            : turn.side === "right"
              ? "turn-badge-right"
              : "turn-badge-left";
          const sideText = turn.side === "right" ? "右ターン" : "左ターン";
          const dur = (turn.durationSec ?? turn.endSec - turn.startSec).toFixed(2);
          const detail = !turn.measurable
            ? "測定不可"
            : isSide
              ? `①内足:${fmtNum(turn.values["inner-lead"], 2)} ／ ②左膝:${fmtNum(
                  turn.kneeLeft,
                  0,
                  "°"
                )}・右膝:${fmtNum(turn.kneeRight, 0, "°")}`
              : `③伸び:${fmtNum(turn.values["outer-extend"], 2)} ／ ④くの字:${fmtNum(
                  turn.values.angulation,
                  1,
                  "°"
                )} ／ ⑤すね差:${fmtNum(turn.values.shin, 1, "°")} ／ ⑫肩傾き:${fmtSignedDeg(
                  turn.shoulderTilt,
                  shoulderEmpty
                )}`;
          return `
            <div class="turn-item">
              <div class="turn-item-header">
                <span>
                  <span class="turn-badge ${badgeClass}">#${idx + 1} ${sideText}</span>
                  <strong>${turn.startSec.toFixed(2)}〜${turn.endSec.toFixed(2)}秒</strong>
                  （${dur}秒）
                </span>
              </div>
              <div class="info-text" style="margin: 4px 0 0 0;">${detail}</div>
            </div>
          `;
        })
        .join("");
    }

    // 脚の傾き（または足の前後差）グラフ
    detailChartTitle.textContent = isSide
      ? "足の前後差のグラフ"
      : "脚の傾きのグラフ";
    const frames = Array.isArray(session.frames) ? session.frames : [];
    drawMetricsChart(detailChartCanvas, {
      frames,
      turns,
      view: session.view,
      currentTimeSec: frames.length > 0 ? frames[0].t : 0,
    });
  }

  async function saveDetailFeedback(patch: {
    agreed?: boolean | null;
    coachNote?: string;
  }): Promise<void> {
    if (!detailSession) return;
    const updated = updateSessionFeedback(detailSession, patch);
    detailSession = updated;
    btnDetailAgreeYes.classList.toggle("btn-active", updated.agreed === true);
    btnDetailAgreeNo.classList.toggle("btn-active", updated.agreed === false);
    if (detailCoachNote.value !== updated.coachNote) {
      detailCoachNote.value = updated.coachNote;
    }
    try {
      await saveSession(updated);
      cachedSessions = cachedSessions.map((s) =>
        s.id === updated.id ? updated : s
      );
      detailSaveStatus.textContent = "保存しました。";
    } catch {
      detailSaveStatus.textContent = "保存に失敗しました。";
    }
  }

  btnDetailBack.addEventListener("click", async () => {
    const y = listScrollY;
    await renderSessionListScreen();
    window.scrollTo(0, y);
  });

  btnDetailAgreeYes.addEventListener("click", () => {
    void saveDetailFeedback({ agreed: true });
  });

  btnDetailAgreeNo.addEventListener("click", () => {
    void saveDetailFeedback({ agreed: false });
  });

  detailCoachNote.addEventListener("change", () => {
    void saveDetailFeedback({ coachNote: detailCoachNote.value });
  });

  btnDetailCopyAi.addEventListener("click", () => {
    if (!detailSession) return;
    const text = buildSingleConsultationText(detailSession, null);
    void copyTextWithFallback(text, detailCopyStatus, detailCopyFallback);
  });

  btnDetailDelete.addEventListener("click", () => {
    detailDeleteConfirm.classList.remove("hidden");
  });

  btnDetailDeleteCancel.addEventListener("click", () => {
    detailDeleteConfirm.classList.add("hidden");
  });

  btnDetailDeleteExec.addEventListener("click", async () => {
    if (!detailSession) return;
    const id = detailSession.id;
    detailSession = null;
    await deleteSessionById(id);
    await renderSessionListScreen();
  });

  sessionListEl.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;

    const openBtn = target.closest<HTMLButtonElement>("button[data-open-detail]");
    if (openBtn) {
      const id = openBtn.dataset.openDetail;
      const found = cachedSessions.find((s) => s.id === id);
      if (found) {
        listScrollY = window.scrollY;
        renderDetailScreen(found);
      }
      return;
    }

    const askBtn = target.closest<HTMLButtonElement>("button[data-ask-del]");
    if (askBtn) {
      const id = askBtn.dataset.askDel;
      const box = sessionListEl.querySelector<HTMLElement>(
        `[data-del-box="${id}"]`
      );
      if (box) box.classList.remove("hidden");
      return;
    }

    const cancelBtn = target.closest<HTMLButtonElement>("button[data-cancel-del]");
    if (cancelBtn) {
      const id = cancelBtn.dataset.cancelDel;
      const box = sessionListEl.querySelector<HTMLElement>(
        `[data-del-box="${id}"]`
      );
      if (box) box.classList.add("hidden");
      return;
    }

    const execBtn = target.closest<HTMLButtonElement>("button[data-exec-del]");
    if (execBtn) {
      const id = execBtn.dataset.execDel;
      if (!id) return;
      await deleteSessionById(id);
      await renderSessionListScreen();
    }
  });

  btnNavList.addEventListener("click", () => {
    void renderSessionListScreen();
  });

  btnListNew.addEventListener("click", () => {
    selectedView = null;
    syncSettingsUI();
    showScreen("setup");
  });

  // 8章 全記録のJSON書き出し
  btnExportJson.addEventListener("click", async () => {
    try {
      const all = await getAllSessions();
      const json = exportSessionsToJson(all);
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `slide-form-sessions-${toLocalYmd(new Date())}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      jsonIoStatus.textContent = `${all.length}件の記録をJSONで書き出しました。`;
      jsonIoStatus.classList.remove("hidden");
    } catch {
      jsonIoStatus.textContent = "JSONの書き出しに失敗しました。";
      jsonIoStatus.classList.remove("hidden");
    }
  });

  // 8章 全記録のJSON読み込み（既存を消さず、同じidは重複させない）
  inputImportJson.addEventListener("change", async () => {
    const file = inputImportJson.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const incoming = parseImportedSessions(text);
      const { added, skipped } = await importSessionsMerge(incoming);
      await renderSessionListScreen();
      jsonIoStatus.textContent = `読み込み完了：${added}件を追加しました（重複スキップ ${skipped}件、既存の記録は残っています）。`;
      jsonIoStatus.classList.remove("hidden");
    } catch (err) {
      jsonIoStatus.textContent = `読み込みに失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`;
      jsonIoStatus.classList.remove("hidden");
    } finally {
      inputImportJson.value = "";
    }
  });

  function formatEtaJa(etaSec: number | null): string {
    if (etaSec === null || !Number.isFinite(etaSec) || etaSec < 0) return "";
    const s = Math.max(1, Math.round(etaSec));
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return ` ・ 残り約${m}分${r}秒`;
    }
    return ` ・ 残り約${s}秒`;
  }

  function resetCarefulAnchors(): void {
    const span = Math.max(0, endSec - startSec);
    carefulAnchors = ANCHOR_RATIOS.map((ratio) => ({
      timeSec: Number((startSec + span * ratio).toFixed(2)),
      box: null,
    }));
    activeAnchorIdx = 0;
    lastBoxSize = null;
  }

  function getActiveSetupBox(): Rect | null {
    return analysisMode === "careful"
      ? carefulAnchors[activeAnchorIdx]?.box ?? null
      : initialBox;
  }

  function setActiveSetupBox(box: Rect | null): void {
    if (box) {
      lastBoxSize = { width: box.width, height: box.height };
    }
    if (analysisMode === "careful") {
      if (carefulAnchors[activeAnchorIdx]) {
        carefulAnchors[activeAnchorIdx].box = box;
      }
      renderCarefulAnchorBar();
    } else {
      initialBox = box;
    }
    updateStartButton();
  }

  function computeZoomRectForBox(
    box: Rect | null,
    zoomed: boolean
  ): Rect {
    if (!zoomed || videoWidth <= 0 || videoHeight <= 0) {
      return { x: 0, y: 0, width: videoWidth, height: videoHeight };
    }
    const vw = videoWidth / 2;
    const vh = videoHeight / 2;
    const cx = box ? box.x + box.width / 2 : videoWidth / 2;
    const cy = box ? box.y + box.height / 2 : videoHeight / 2;
    const x = Math.max(0, Math.min(videoWidth - vw, cx - vw / 2));
    const y = Math.max(0, Math.min(videoHeight - vh, cy - vh / 2));
    return { x, y, width: vw, height: vh };
  }

  function renderCarefulAnchorBar(): void {
    const isCareful = analysisMode === "careful";
    carefulAnchorBar.classList.toggle("hidden", !isCareful);
    btnAnchorPrevFrame.classList.toggle("hidden", !isCareful);
    btnAnchorNextFrame.classList.toggle("hidden", !isCareful);
    btnAnchorNextStep.classList.toggle(
      "hidden",
      !isCareful || activeAnchorIdx >= ANCHOR_RATIOS.length - 1
    );
    if (!isCareful) {
      setupCanvasHint.textContent =
        "最初のコマで、滑走者を指またはマウスで四角く囲んでください";
      return;
    }
    const cur = carefulAnchors[activeAnchorIdx];
    const doneCount = carefulAnchors.filter((a) => a.box !== null).length;
    carefulAnchorLabel.textContent = `囲み ${activeAnchorIdx + 1} / 5（${
      ANCHOR_NAMES[activeAnchorIdx]
    }・${cur.timeSec.toFixed(1)}秒） — 完了 ${doneCount}/5`;
    setupCanvasHint.textContent = lastBoxSize
      ? "ドラッグで囲むか、滑走者を1回タップ（前の囲みサイズを引き継ぎ）してください。隠れていれば少し前・少し後でずらせます。"
      : "滑走者を指またはマウスで四角く囲んでください。隠れていれば少し前・少し後でずらせます。";

    carefulAnchorPills.innerHTML = carefulAnchors
      .map((a, idx) => {
        const done = a.box !== null;
        const active = idx === activeAnchorIdx;
        return `<button type="button" data-anchor-idx="${idx}" class="${
          active ? "btn-active" : ""
        }" style="min-height: 36px; padding: 4px 8px; font-size: 0.8rem;">${
          idx + 1
        }:${ANCHOR_NAMES[idx]}${done ? "✓" : ""}</button>`;
      })
      .join("");
  }

  function syncModeUI(): void {
    btnModeCareful.classList.toggle("btn-active", analysisMode === "careful");
    btnModeFast.classList.toggle("btn-active", analysisMode === "fast");
    modeHint.textContent =
      analysisMode === "careful"
        ? "5か所で囲み、双方向・多尺度・服の色・反転平均（fp32）で正確に追跡します。時間はかかりますが横切りに強いです。"
        : "最初の1か所だけ囲んで素早く分析します（q4f16 標準）。";
    renderCarefulAnchorBar();
    updateStartButton();
  }

  async function seekToActiveSetupFrame(): Promise<void> {
    if (videoDuration <= 0) return;
    const t =
      analysisMode === "careful"
        ? carefulAnchors[activeAnchorIdx]?.timeSec ?? startSec
        : startSec;
    await seekVideo(video, t);
    drawSetupFrame();
  }

  function updateStartButton(): void {
    const carefulReady =
      analysisMode === "careful"
        ? carefulAnchors.every((a) => a.box !== null)
        : initialBox !== null;
    const ready =
      videoDuration > 0 &&
      carefulReady &&
      selectedView !== null &&
      endSec > startSec;
    btnStartAnalysis.disabled = !ready;
    if (videoDuration <= 0) {
      startHint.textContent = "動画を選ぶと開始位置と囲みを設定できます。";
    } else if (!selectedView) {
      startHint.textContent = "「見えている向き」を選んでください。";
    } else if (!carefulReady) {
      if (analysisMode === "careful") {
        const doneCount = carefulAnchors.filter((a) => a.box !== null).length;
        startHint.textContent = `5か所すべて囲むと開始できます（現在 ${doneCount}/5）。`;
      } else {
        startHint.textContent = "最初のコマで滑走者を四角く囲むと開始できます。";
      }
    } else {
      const dur = (endSec - startSec).toFixed(1);
      const modeLbl =
        analysisMode === "careful" ? "じっくり分析（fp32）" : "はやい分析";
      startHint.textContent = `${modeLbl}で ${dur}秒（約${Math.round(
        (endSec - startSec) * fps
      )}コマ）を分析します。`;
    }
  }

  function clientToCanvasCoords(
    canvas: HTMLCanvasElement,
    clientX: number,
    clientY: number
  ): Point2D {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(rect.width, 1);
    const scaleY = canvas.height / Math.max(rect.height, 1);
    return {
      x: Math.max(0, Math.min(canvas.width, (clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(canvas.height, (clientY - rect.top) * scaleY)),
    };
  }

  function bindBoxSelector(
    canvas: HTMLCanvasElement,
    onBoxChange: (box: Rect | null) => void,
    redrawBase: () => void
  ): void {
    let dragging = false;
    let startPt: Point2D | null = null;

    const renderWithBox = (box: Rect | null) => {
      redrawBase();
      if (box) {
        const ctx = canvas.getContext("2d")!;
        drawSelectionBox(ctx, box, canvas.width, canvas.height);
      }
    };

    canvas.addEventListener("pointerdown", (e) => {
      if (canvas.width <= 0 || canvas.height <= 0) return;
      canvas.setPointerCapture(e.pointerId);
      dragging = true;
      startPt = clientToCanvasCoords(canvas, e.clientX, e.clientY);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!dragging || !startPt) return;
      const cur = clientToCanvasCoords(canvas, e.clientX, e.clientY);
      renderWithBox({
        x: Math.min(startPt.x, cur.x),
        y: Math.min(startPt.y, cur.y),
        width: Math.abs(cur.x - startPt.x),
        height: Math.abs(cur.y - startPt.y),
      });
    });

    const finishDrag = (e: PointerEvent) => {
      if (!dragging || !startPt) return;
      dragging = false;
      const cur = clientToCanvasCoords(canvas, e.clientX, e.clientY);
      const width = Math.abs(cur.x - startPt.x);
      const height = Math.abs(cur.y - startPt.y);
      const minSize = Math.max(12, Math.min(canvas.width, canvas.height) * 0.03);
      if (width >= minSize && height >= minSize) {
        const box: Rect = {
          x: Math.min(startPt.x, cur.x),
          y: Math.min(startPt.y, cur.y),
          width,
          height,
        };
        renderWithBox(box);
        onBoxChange(box);
      } else {
        renderWithBox(null);
        onBoxChange(null);
      }
      startPt = null;
    };

    canvas.addEventListener("pointerup", finishDrag);
    canvas.addEventListener("pointercancel", () => {
      dragging = false;
      startPt = null;
    });
  }

  function drawSetupFrame(): void {
    if (videoWidth <= 0 || videoHeight <= 0) return;
    setupCanvas.width = videoWidth;
    setupCanvas.height = videoHeight;
    const ctx = setupCanvas.getContext("2d")!;
    const activeBox = getActiveSetupBox();
    const vr = computeZoomRectForBox(activeBox, setupZoomed);
    ctx.drawImage(video, vr.x, vr.y, vr.width, vr.height, 0, 0, videoWidth, videoHeight);
    if (activeBox) {
      const mapped = mapRectToView(activeBox, vr, videoWidth, videoHeight);
      if (mapped) {
        drawSelectionBox(ctx, mapped, videoWidth, videoHeight);
      }
    }
  }

  function drawRepairFrame(): void {
    if (videoWidth <= 0 || videoHeight <= 0) return;
    repairCanvas.width = videoWidth;
    repairCanvas.height = videoHeight;
    const ctx = repairCanvas.getContext("2d")!;
    const vr = computeZoomRectForBox(repairBox, repairZoomed);
    ctx.drawImage(video, vr.x, vr.y, vr.width, vr.height, 0, 0, videoWidth, videoHeight);
    if (repairBox) {
      const mapped = mapRectToView(repairBox, vr, videoWidth, videoHeight);
      if (mapped) {
        drawSelectionBox(ctx, mapped, videoWidth, videoHeight);
      }
    }
  }

  function drawReselectFrame(): void {
    if (videoWidth <= 0 || videoHeight <= 0) return;
    reselectCanvas.width = videoWidth;
    reselectCanvas.height = videoHeight;
    const ctx = reselectCanvas.getContext("2d")!;
    ctx.drawImage(video, 0, 0, videoWidth, videoHeight);
    if (reselectBox) {
      drawSelectionBox(ctx, reselectBox, videoWidth, videoHeight);
    }
  }

  function bindZoomableBoxSelector(params: {
    canvas: HTMLCanvasElement;
    getViewRect: () => Rect;
    redrawBase: () => void;
    onBoxChange: (vidBox: Rect | null) => void;
    allowTapInheritSize?: () => { width: number; height: number } | null;
  }): void {
    const { canvas, getViewRect, redrawBase, onBoxChange, allowTapInheritSize } =
      params;
    let dragging = false;
    let startPt: Point2D | null = null;
    let activeVr: Rect = { x: 0, y: 0, width: 1, height: 1 };

    const canvasToVideoRect = (cBox: Rect, vr: Rect): Rect => ({
      x: Math.max(0, vr.x + (cBox.x / canvas.width) * vr.width),
      y: Math.max(0, vr.y + (cBox.y / canvas.height) * vr.height),
      width: Math.min(videoWidth, (cBox.width / canvas.width) * vr.width),
      height: Math.min(videoHeight, (cBox.height / canvas.height) * vr.height),
    });

    canvas.addEventListener("pointerdown", (e) => {
      if (canvas.width <= 0 || canvas.height <= 0) return;
      canvas.setPointerCapture(e.pointerId);
      dragging = true;
      activeVr = getViewRect();
      startPt = clientToCanvasCoords(canvas, e.clientX, e.clientY);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!dragging || !startPt) return;
      const cur = clientToCanvasCoords(canvas, e.clientX, e.clientY);
      redrawBase();
      const ctx = canvas.getContext("2d")!;
      drawSelectionBox(
        ctx,
        {
          x: Math.min(startPt.x, cur.x),
          y: Math.min(startPt.y, cur.y),
          width: Math.abs(cur.x - startPt.x),
          height: Math.abs(cur.y - startPt.y),
        },
        canvas.width,
        canvas.height
      );
    });

    const finishDrag = (e: PointerEvent) => {
      if (!dragging || !startPt) return;
      dragging = false;
      const cur = clientToCanvasCoords(canvas, e.clientX, e.clientY);
      const width = Math.abs(cur.x - startPt.x);
      const height = Math.abs(cur.y - startPt.y);
      const minSize = Math.max(12, Math.min(canvas.width, canvas.height) * 0.03);

      if (width >= minSize && height >= minSize) {
        const vidBox = canvasToVideoRect(
          {
            x: Math.min(startPt.x, cur.x),
            y: Math.min(startPt.y, cur.y),
            width,
            height,
          },
          activeVr
        );
        onBoxChange(vidBox);
      } else {
        // ドラッグが小さい場合：前の囲みの大きさを引き継いでタップ位置を中心に配置
        const inherit = allowTapInheritSize?.();
        if (inherit && videoWidth > 0 && videoHeight > 0) {
          const cx = activeVr.x + (cur.x / canvas.width) * activeVr.width;
          const cy = activeVr.y + (cur.y / canvas.height) * activeVr.height;
          const bx = Math.max(
            0,
            Math.min(videoWidth - inherit.width, cx - inherit.width / 2)
          );
          const by = Math.max(
            0,
            Math.min(videoHeight - inherit.height, cy - inherit.height / 2)
          );
          onBoxChange({
            x: bx,
            y: by,
            width: Math.min(videoWidth, inherit.width),
            height: Math.min(videoHeight, inherit.height),
          });
        } else {
          onBoxChange(null);
        }
      }
      startPt = null;
    };

    canvas.addEventListener("pointerup", finishDrag);
    canvas.addEventListener("pointercancel", () => {
      dragging = false;
      startPt = null;
    });
  }

  bindZoomableBoxSelector({
    canvas: setupCanvas,
    getViewRect: () => computeZoomRectForBox(getActiveSetupBox(), setupZoomed),
    redrawBase: () => {
      const ctx = setupCanvas.getContext("2d")!;
      const vr = computeZoomRectForBox(getActiveSetupBox(), setupZoomed);
      ctx.drawImage(video, vr.x, vr.y, vr.width, vr.height, 0, 0, videoWidth, videoHeight);
    },
    onBoxChange: (vidBox) => {
      setActiveSetupBox(vidBox);
      drawSetupFrame();
    },
    allowTapInheritSize: () =>
      analysisMode === "careful" ? lastBoxSize : null,
  });

  bindZoomableBoxSelector({
    canvas: repairCanvas,
    getViewRect: () => computeZoomRectForBox(repairBox, repairZoomed),
    redrawBase: () => {
      const ctx = repairCanvas.getContext("2d")!;
      const vr = computeZoomRectForBox(repairBox, repairZoomed);
      ctx.drawImage(video, vr.x, vr.y, vr.width, vr.height, 0, 0, videoWidth, videoHeight);
    },
    onBoxChange: (vidBox) => {
      repairBox = vidBox;
      if (vidBox) lastBoxSize = { width: vidBox.width, height: vidBox.height };
      btnRepairRun.disabled = repairBox === null;
      drawRepairFrame();
    },
    allowTapInheritSize: () => lastBoxSize,
  });

  btnModeCareful.addEventListener("click", () => {
    analysisMode = "careful";
    syncModeUI();
    void seekToActiveSetupFrame();
  });
  btnModeFast.addEventListener("click", () => {
    analysisMode = "fast";
    syncModeUI();
    void seekToActiveSetupFrame();
  });

  btnSetupZoom.addEventListener("click", () => {
    setupZoomed = !setupZoomed;
    btnSetupZoom.classList.toggle("btn-active", setupZoomed);
    btnSetupZoom.textContent = setupZoomed ? "拡大中（戻す）" : "拡大（×2）";
    drawSetupFrame();
  });

  carefulAnchorPills.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-anchor-idx]"
    );
    if (!btn) return;
    const idx = parseInt(btn.dataset.anchorIdx ?? "0", 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= carefulAnchors.length) return;
    activeAnchorIdx = idx;
    renderCarefulAnchorBar();
    void seekToActiveSetupFrame();
  });

  btnAnchorPrevFrame.addEventListener("click", () => {
    if (analysisMode !== "careful" || videoDuration <= 0) return;
    const cur = carefulAnchors[activeAnchorIdx];
    cur.timeSec = Number(Math.max(startSec, cur.timeSec - 0.1).toFixed(2));
    renderCarefulAnchorBar();
    void seekToActiveSetupFrame();
  });

  btnAnchorNextFrame.addEventListener("click", () => {
    if (analysisMode !== "careful" || videoDuration <= 0) return;
    const cur = carefulAnchors[activeAnchorIdx];
    cur.timeSec = Number(Math.min(endSec, cur.timeSec + 0.1).toFixed(2));
    renderCarefulAnchorBar();
    void seekToActiveSetupFrame();
  });

  btnAnchorNextStep.addEventListener("click", () => {
    if (activeAnchorIdx < carefulAnchors.length - 1) {
      activeAnchorIdx++;
      renderCarefulAnchorBar();
      void seekToActiveSetupFrame();
    }
  });

  btnRepairZoom.addEventListener("click", () => {
    repairZoomed = !repairZoomed;
    btnRepairZoom.classList.toggle("btn-active", repairZoomed);
    btnRepairZoom.textContent = repairZoomed ? "拡大中（戻す）" : "拡大（×2）";
    drawRepairFrame();
  });

  btnRepairPrev.addEventListener("click", async () => {
    if (!currentResult) return;
    repairTimeSec = Number(
      Math.max(currentResult.range.startSec, repairTimeSec - 0.1).toFixed(2)
    );
    repairMessage.textContent = `時刻 ${repairTimeSec.toFixed(
      1
    )}秒：本人を囲んでください（タップで前の囲みサイズを引き継げます）`;
    await seekVideo(video, repairTimeSec);
    drawRepairFrame();
  });

  btnRepairNext.addEventListener("click", async () => {
    if (!currentResult) return;
    repairTimeSec = Number(
      Math.min(currentResult.range.endSec, repairTimeSec + 0.1).toFixed(2)
    );
    repairMessage.textContent = `時刻 ${repairTimeSec.toFixed(
      1
    )}秒：本人を囲んでください（タップで前の囲みサイズを引き継げます）`;
    await seekVideo(video, repairTimeSec);
    drawRepairFrame();
  });

  btnRepairCancel.addEventListener("click", () => {
    showScreen("result");
  });

  btnRepairRun.addEventListener("click", async () => {
    if (!currentResult || !currentCarefulCache || !repairBox) return;
    showScreen("analyzing");
    analyzeSlowWarn.classList.add("hidden");
    analyzeProgressFill.style.width = "0%";
    analyzeStatus.textContent = "追加した囲みの前後1秒を計算し直しています…";

    abortController = new AbortController();
    const signal = abortController.signal;
    analyzeCanvas.width = videoWidth;
    analyzeCanvas.height = videoHeight;
    const analyzeCtx = analyzeCanvas.getContext("2d")!;

    try {
      await detector.init("vitpose", (msg) => {
        analyzeStatus.textContent = msg;
      }, "fp32");

      const rep = await repairCarefulSegment({
        cache: currentCarefulCache,
        video,
        detector,
        newAnchor: { timeSec: repairTimeSec, box: repairBox },
        signal,
        onProgress: (info) => {
          const pct = Math.min(100, Math.round((info.done / Math.max(1, info.total)) * 100));
          analyzeProgressFill.style.width = `${pct}%`;
          analyzeStatus.textContent = `${info.phase} (${pct}%)${formatEtaJa(info.etaSec)}`;
          analyzeCtx.drawImage(video, 0, 0, videoWidth, videoHeight);
          drawSkeletonOverlay(analyzeCtx, info.landmarks, info.crop, {
            showCrop: true,
            showLabels: false,
            videoWidth,
            videoHeight,
          });
        },
      });
      currentCarefulCache = rep.cache;
      abortController = null;
      recomputeAnalysis(rep.rawFrames, currentResult.rollRefs, null, true);
      showScreen("result");
      await renderResultFrame(currentFrameIndex);
    } catch (err) {
      abortController = null;
      showScreen("result");
      analyzeStatus.textContent = `再計算に失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
  });

  syncModeUI();

  bindBoxSelector(
    reselectCanvas,
    (box) => {
      reselectBox = box;
      btnResumeAnalysis.disabled = box === null;
    },
    () => {
      const ctx = reselectCanvas.getContext("2d")!;
      ctx.drawImage(video, 0, 0, videoWidth, videoHeight);
    }
  );

  // 動画ファイル選択
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;

    videoError.classList.add("hidden");
    videoError.textContent = "";
    initialBox = null;

    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
    }
    currentObjectUrl = URL.createObjectURL(file);
    videoName = file.name;
    videoSize = file.size;
    video.src = currentObjectUrl;

    try {
      await new Promise<void>((resolve, reject) => {
        const onLoaded = () => {
          cleanup();
          resolve();
        };
        const onErr = () => {
          cleanup();
          reject(new Error("load failed"));
        };
        const cleanup = () => {
          video.removeEventListener("loadeddata", onLoaded);
          video.removeEventListener("error", onErr);
        };
        video.addEventListener("loadeddata", onLoaded, { once: true });
        video.addEventListener("error", onErr, { once: true });
        video.load();
      });

      if (
        !Number.isFinite(video.duration) ||
        video.duration <= 0 ||
        video.videoWidth <= 0 ||
        video.videoHeight <= 0
      ) {
        throw new Error("invalid video metadata");
      }

      videoDuration = video.duration;
      videoWidth = video.videoWidth;
      videoHeight = video.videoHeight;

      startSec = 0;
      endSec = Math.min(videoDuration, CONFIG.DEFAULT_RANGE_SEC);

      inputStartSec.disabled = false;
      inputEndSec.disabled = false;
      sliderStartSec.disabled = false;

      inputStartSec.max = videoDuration.toFixed(1);
      inputEndSec.max = videoDuration.toFixed(1);
      sliderStartSec.max = Math.max(0, videoDuration - 0.5).toFixed(1);

      inputStartSec.value = startSec.toFixed(1);
      inputEndSec.value = endSec.toFixed(1);
      sliderStartSec.value = startSec.toFixed(1);

      videoMeta.textContent = `${videoName}（${videoWidth}×${videoHeight}、${videoDuration.toFixed(
        1
      )}秒）`;

      setupCanvasArea.classList.remove("hidden");
      resetCarefulAnchors();
      renderCarefulAnchorBar();
      await seekToActiveSetupFrame();
      updateStartButton();
      updateBenchVideoStatus();
    } catch {
      videoDuration = 0;
      videoWidth = 0;
      videoHeight = 0;
      setupCanvasArea.classList.add("hidden");
      videoError.textContent =
        "この形式は開けません。MP4（H.264）に変換してください";
      videoError.classList.remove("hidden");
      updateStartButton();
    }
  });

  async function syncRange(changed: "start" | "end"): Promise<void> {
    if (videoDuration <= 0) return;

    let s = parseFloat(inputStartSec.value);
    let e = parseFloat(inputEndSec.value);
    if (!Number.isFinite(s)) s = 0;
    if (!Number.isFinite(e)) e = Math.min(videoDuration, s + CONFIG.DEFAULT_RANGE_SEC);

    s = Math.max(0, Math.min(videoDuration - 0.2, s));
    e = Math.max(0.2, Math.min(videoDuration, e));

    if (changed === "start") {
      if (e <= s) e = Math.min(videoDuration, s + CONFIG.DEFAULT_RANGE_SEC);
      if (e - s > CONFIG.MAX_RANGE_SEC) e = Math.min(videoDuration, s + CONFIG.MAX_RANGE_SEC);
    } else {
      if (e <= s) s = Math.max(0, e - CONFIG.DEFAULT_RANGE_SEC);
      if (e - s > CONFIG.MAX_RANGE_SEC) s = Math.max(0, e - CONFIG.MAX_RANGE_SEC);
    }

    startSec = Number(s.toFixed(2));
    endSec = Number(e.toFixed(2));
    inputStartSec.value = startSec.toFixed(1);
    inputEndSec.value = endSec.toFixed(1);
    sliderStartSec.value = startSec.toFixed(1);

    resetCarefulAnchors();
    renderCarefulAnchorBar();
    if (changed === "start" || analysisMode === "careful") {
      initialBox = null;
      await seekToActiveSetupFrame();
    }
    updateStartButton();
  }

  inputStartSec.addEventListener("change", () => void syncRange("start"));
  inputEndSec.addEventListener("change", () => void syncRange("end"));
  sliderStartSec.addEventListener("input", () => {
    inputStartSec.value = sliderStartSec.value;
    void syncRange("start");
  });

  btnClearBox.addEventListener("click", () => {
    setActiveSetupBox(null);
    drawSetupFrame();
  });

  btnFps30.addEventListener("click", () => {
    fps = 30;
    btnFps30.classList.add("btn-active");
    btnFps15.classList.remove("btn-active");
    updateStartButton();
  });
  btnFps15.addEventListener("click", () => {
    fps = 15;
    btnFps15.classList.add("btn-active");
    btnFps30.classList.remove("btn-active");
    updateStartButton();
  });

  function setCropMultiplier(val: number, activeBtn: HTMLButtonElement): void {
    cropMultiplier = val;
    for (const btn of [btnCrop15, btnCrop20, btnCrop25, btnCrop30]) {
      btn.classList.toggle("btn-active", btn === activeBtn);
    }
  }
  btnCrop15.addEventListener("click", () => setCropMultiplier(1.6, btnCrop15));
  btnCrop20.addEventListener("click", () => setCropMultiplier(1.8, btnCrop20));
  btnCrop25.addEventListener("click", () => setCropMultiplier(2.2, btnCrop25));
  btnCrop30.addEventListener("click", () => setCropMultiplier(2.6, btnCrop30));

  function setModelVariant(
    variant: PoseModelVariant,
    activeBtn: HTMLButtonElement
  ): void {
    modelVariant = variant;
    for (const btn of [btnModelVitpose, btnModelFull, btnModelHeavy]) {
      btn.classList.toggle("btn-active", btn === activeBtn);
    }
  }
  btnModelVitpose.addEventListener("click", () =>
    setModelVariant("vitpose", btnModelVitpose)
  );
  btnModelFull.addEventListener("click", () =>
    setModelVariant("full", btnModelFull)
  );
  btnModelHeavy.addEventListener("click", () =>
    setModelVariant("heavy", btnModelHeavy)
  );

  // モデルの型（ViTPose: q4f16 標準 / fp32 確認用）
  btnDtypeQ4f16.addEventListener("click", () => {
    vitposeDtype = "q4f16";
    btnDtypeQ4f16.classList.add("btn-active");
    btnDtypeFp32.classList.remove("btn-active");
    void refreshOfflineStatus();
  });
  btnDtypeFp32.addEventListener("click", () => {
    vitposeDtype = "fp32";
    btnDtypeFp32.classList.add("btn-active");
    btnDtypeQ4f16.classList.remove("btn-active");
    void refreshOfflineStatus();
  });

  btnResumeAnalysis.addEventListener("click", () => {
    if (!reselectBox || !reselectResolver) return;
    const chosen = reselectBox;
    const resolver = reselectResolver;
    reselectResolver = null;
    reselectBox = null;
    showScreen("analyzing");
    resolver(chosen);
  });

  btnStopFromReselect.addEventListener("click", () => {
    if (!reselectResolver) return;
    const resolver = reselectResolver;
    reselectResolver = null;
    reselectBox = null;
    resolver(null);
  });

  function askUserToReselect(timeSec: number): Promise<Rect | null> {
    reselectBox = null;
    btnResumeAnalysis.disabled = true;
    reselectMessage.textContent = `${timeSec.toFixed(
      2
    )}秒付近で${CONFIG.MAX_CONSECUTIVE_MISSES}コマ続けて検出できませんでした。滑走者を四角く囲み直してください。`;
    showScreen("reselect");
    drawReselectFrame();
    return new Promise<Rect | null>((resolve) => {
      reselectResolver = resolve;
    });
  }

  /**
   * 骨格データから 4.5（左右反転補正 → 補間・平滑化）→ 5章 指標計算 → ターン集計 を再計算する。
   */
  function recomputeAnalysis(
    rawFrames: PoseFrame[],
    rollRefs: RollRef[],
    existingTurns: Turn[] | null,
    reDetectTurns: boolean,
    nextSlopeDeg?: number | null
  ): void {
    if (!currentResult) return;
    const slopeDeg =
      nextSlopeDeg !== undefined ? nextSlopeDeg : currentResult.slopeDeg;
    const flipRes = fixBriefLeftRightFlips(rawFrames, currentResult.fps);
    const smoothedFrames = cleanAndSmoothPoseFrames(
      flipRes.frames,
      currentResult.fps
    );
    const frameMetrics = computeAllFrameMetrics(
      smoothedFrames,
      currentResult.settings,
      rollRefs,
      slopeDeg
    );

    let baseTurns: Turn[];
    if (reDetectTurns) {
      baseTurns =
        currentResult.settings.view === "side" ? [] : detectTurns(frameMetrics);
    } else {
      baseTurns = existingTurns ?? currentResult.turns;
    }

    const turns = populateTurnValues(
      baseTurns,
      smoothedFrames,
      frameMetrics,
      currentResult.settings,
      rollRefs
    );
    const summary = summarizeTurns(turns);
    const turnDurationSummary = summarizeTurnDurations(turns);
    const kneeSummary = summarizeKneeAngles(turns);
    const displayOnlySummary = summarizeDisplayOnlyMetrics(turns);
    const detectionRate = computeDetectionRate(
      rawFrames,
      frameMetrics,
      currentResult.settings.view
    );

    currentResult = {
      ...currentResult,
      rawFrames,
      flipFixedFrames: flipRes.frames,
      flipFixSummary: {
        fixedIntervalCount: flipRes.fixedIntervalCount,
        fixedFrameCount: flipRes.fixedFrameCount,
        suspectIntervals: flipRes.suspectIntervals,
      },
      smoothedFrames,
      rollRefs,
      slopeDeg,
      frameMetrics,
      turns,
      summary,
      turnDurationSummary,
      kneeSummary,
      displayOnlySummary,
      detectionRate,
    };

    // 同じ実行回の履歴エントリを最新集計で更新する
    const idx = runHistory.findIndex((r) => r.runId === currentRunId);
    if (idx >= 0) {
      runHistory[idx] = { ...runHistory[idx], summary };
    }

    refreshResultUI();
    void updateAdviceAndSaveSession();
  }

  /**
   * 最も差が出た場面を1枚、骨格を重ねて選手の周りを切り抜いたJPEG（長い辺640px、画質0.8）にする。
   * 作れなくても記録の保存は失敗させないため、例外時は undefined を返す。
   */
  async function captureKeyframeJpegDataUrl(
    r: Stage2Result,
    advice: Advice
  ): Promise<string | undefined> {
    try {
      if (r.smoothedFrames.length === 0 || r.videoWidth <= 0 || r.videoHeight <= 0) {
        return undefined;
      }
      let targetIdx = Math.floor(r.smoothedFrames.length / 2);
      if (
        advice.kind === "fix" &&
        advice.turnIndex >= 0 &&
        advice.turnIndex < r.turns.length
      ) {
        const turn = r.turns[advice.turnIndex];
        const midT = (turn.startSec + turn.endSec) / 2;
        let best = 0;
        let bestDiff = Infinity;
        for (let i = 0; i < r.smoothedFrames.length; i++) {
          const d = Math.abs(r.smoothedFrames[i].t - midT);
          if (d < bestDiff) {
            bestDiff = d;
            best = i;
          }
        }
        targetIdx = best;
      }

      const frame = r.smoothedFrames[targetIdx];
      if (!frame) return undefined;

      const prevTime = video.currentTime;
      await seekVideo(video, frame.t);

      const viewRect: Rect = computeZoomViewRect({
        landmarks: frame.landmarks,
        cropRect: frame.cropRect,
        videoWidth: r.videoWidth,
        videoHeight: r.videoHeight,
      });

      const longEdge = Math.max(viewRect.width, viewRect.height);
      const scale = longEdge > 640 ? 640 / longEdge : 1;
      const outW = Math.max(1, Math.round(viewRect.width * scale));
      const outH = Math.max(1, Math.round(viewRect.height * scale));

      const off = document.createElement("canvas");
      off.width = outW;
      off.height = outH;
      const ctx = off.getContext("2d");
      if (!ctx) return undefined;

      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(
        video,
        viewRect.x,
        viewRect.y,
        viewRect.width,
        viewRect.height,
        0,
        0,
        outW,
        outH
      );

      if (frame.landmarks) {
        const mapped = mapLandmarksToView(
          frame.landmarks,
          viewRect,
          outW,
          outH
        );
        drawSkeletonOverlay(ctx, mapped, null, {
          showCrop: false,
          showLabels: false,
          dotSize: "medium",
          videoWidth: outW,
          videoHeight: outH,
        });
      }

      const dataUrl = off.toDataURL("image/jpeg", 0.8);
      if (Number.isFinite(prevTime) && Math.abs(prevTime - frame.t) > 0.01) {
        try {
          await seekVideo(video, prevTime);
        } catch {
          // 元の時刻に戻せなくても問題ない
        }
      }
      return dataUrl.startsWith("data:image/jpeg") ? dataUrl : undefined;
    } catch {
      return undefined;
    }
  }

  async function updateAdviceAndSaveSession(): Promise<void> {
    if (!currentResult) return;
    const myOpSeq = ++adviceOpSeq;
    const r = currentResult;
    const createdAtSnapshot = currentCreatedAt || new Date().toISOString();
    const agreedSnapshot = currentAgreed;
    const coachNoteSnapshot = currentCoachNote;

    let sessions: Session[] = [];
    try {
      sessions = await getAllSessions();
    } catch {
      sessions = [];
    }

    // 待っている間に新しい計算が始まっていたら、古いほうの表示と保存は行わない
    if (myOpSeq !== adviceOpSeq) return;
    cachedSessions = sessions;

    const modelId =
      r.modelVariant === "vitpose"
        ? "onnx-community/vitpose-base-simple"
        : `mediapipe-${r.modelVariant}`;
    const dtype = r.dtype;
    const currentVideo = {
      videoName: r.videoName,
      videoSize: r.videoSize,
      range: r.range,
    };

    const baseline = computeBaseline(
      sessions,
      {
        sport: r.settings.sport,
        technique: r.settings.technique,
        capture: r.settings.capture,
        view: r.settings.view,
        modelId,
        dtype,
        mode: r.mode ?? "fast",
      },
      r.sessionId,
      currentVideo
    );
    currentBaseline = baseline;

    const effectiveSummary =
      r.settings.view === "side"
        ? mergeSameDaySideSummary(
            r.summary,
            createdAtSnapshot,
            r.settings.sport,
            r.settings.technique,
            sessions,
            r.sessionId
          )
        : r.summary;

    // 今と同じ動画の記録を飛ばして、別の動画の直近の記録を使う（6.2）
    const prevSession = findPreviousDifferentVideoSession(
      sessions,
      currentVideo,
      r.sessionId
    );
    const prevAdviceMetric =
      prevSession?.advice.kind === "fix" ? prevSession.advice.metric : null;

    const mismatch = evaluateViewMismatch(r.flipFixedFrames, r.settings.view);

    currentAdvice = selectAdvice({
      summary: effectiveSummary,
      turns: r.turns,
      detectionRate: r.detectionRate,
      view: r.settings.view,
      viewMismatchWarning: mismatch.shouldWarn,
      baseline,
      focusMetric,
      prevAdviceMetric,
    });

    const pres = buildAdvicePresentation({
      advice: currentAdvice,
      technique: r.settings.technique,
      view: r.settings.view,
      summary: effectiveSummary,
      detectionRate: r.detectionRate,
      prevAdviceMetric,
    });

    adviceHeadline.textContent = pres.headline;
    adviceReason.textContent = pres.reason;
    if (pres.disclaimer) {
      adviceDisclaimer.textContent = pres.disclaimer;
      adviceDisclaimer.classList.remove("hidden");
    } else {
      adviceDisclaimer.textContent = "";
      adviceDisclaimer.classList.add("hidden");
    }
    adviceCertainty.textContent = pres.certainty;

    if (pres.turnIndex >= 0 && pres.turnIndex < r.turns.length) {
      btnAdviceJump.classList.remove("hidden");
      btnAdviceJump.dataset.turnIdx = String(pres.turnIndex);
    } else {
      btnAdviceJump.classList.add("hidden");
    }

    if (pres.prevUnmeasurableNote) {
      advicePrevNote.textContent = pres.prevUnmeasurableNote;
      advicePrevNote.classList.remove("hidden");
    } else {
      advicePrevNote.classList.add("hidden");
    }

    const prevProgress = evaluatePrevTaskProgress(
      prevSession?.advice ?? null,
      prevSession?.summary ?? null,
      effectiveSummary
    );
    const progLabel = formatPrevProgressLabel(prevProgress);
    if (progLabel && prevAdviceMetric) {
      advicePrevProgress.textContent = `前回の課題（${metricNameJa(
        prevAdviceMetric
      )}）：${progLabel}`;
      advicePrevProgress.classList.remove("hidden");
    } else {
      advicePrevProgress.classList.add("hidden");
    }

    // 最も差が出た場面のキーフレームJPEGを1枚生成（失敗しても保存は継続する）
    const kfKey = `${r.sessionId}:${
      currentAdvice.kind === "fix" ? currentAdvice.turnIndex : -1
    }`;
    if (currentKeyframeTurnKey !== kfKey) {
      const captured = await captureKeyframeJpegDataUrl(r, currentAdvice);
      if (myOpSeq !== adviceOpSeq) return;
      currentKeyframeImage = captured;
      currentKeyframeTurnKey = kfKey;
    }

    // 8章 Session 形式で IndexedDB に保存（実際に使った r.dtype をそのまま保存）
    const session: Session = buildSessionFromResult({
      result: r,
      createdAt: createdAtSnapshot,
      advice: currentAdvice,
      agreed: agreedSnapshot,
      coachNote: sanitizeCoachNote(coachNoteSnapshot),
      keyframeImage: currentKeyframeImage,
    });
    currentSavedSession = session;

    try {
      await saveSession(session);
      if (myOpSeq !== adviceOpSeq) return;
      sessionSaveStatus.textContent = "この分析結果を端末内（IndexedDB）に保存しました。";
    } catch {
      if (myOpSeq !== adviceOpSeq) return;
      sessionSaveStatus.textContent = "端末内への保存に失敗しました。";
    }
  }

  // 分析実行
  btnStartAnalysis.addEventListener("click", async () => {
    if (videoDuration <= 0 || !selectedView) return;
    const isCareful = analysisMode === "careful";
    if (isCareful) {
      if (!carefulAnchors.every((a) => a.box !== null)) return;
    } else {
      if (!initialBox) return;
    }

    const activeSettings: CaptureSettings = {
      sport: "ski",
      ...nonViewSettings,
      view: selectedView,
    };

    showScreen("analyzing");
    analyzeSlowWarn.classList.add("hidden");
    analyzeProgressFill.style.width = "0%";
    analyzeStatus.textContent = isCareful
      ? "じっくり分析用の骨格検出モデル（ViTPose fp32）を読み込んでいます…"
      : "骨格検出モデルを読み込んでいます…";

    abortController = new AbortController();
    const signal = abortController.signal;

    const effectiveVariant: PoseModelVariant = isCareful
      ? "vitpose"
      : modelVariant;
    const effectiveDtype: VitPoseDtype = isCareful ? "fp32" : vitposeDtype;

    try {
      await detector.init(
        effectiveVariant,
        (msg) => {
          analyzeStatus.textContent = msg;
        },
        effectiveDtype
      );
    } catch (err) {
      showScreen("setup");
      videoError.textContent = `モデルの読み込みに失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`;
      videoError.classList.remove("hidden");
      return;
    }

    const timestamps = buildFrameTimestamps(startSec, endSec, fps);
    let rawFrames: PoseFrame[] = [];
    let retryCount = 0;
    let cancelled = false;
    let elapsedMs = 0;

    analyzeCanvas.width = videoWidth;
    analyzeCanvas.height = videoHeight;
    const analyzeCtx = analyzeCanvas.getContext("2d")!;

    if (isCareful) {
      const anchors: CarefulAnchorInput[] = carefulAnchors
        .filter((a): a is { timeSec: number; box: Rect } => a.box !== null)
        .map((a) => ({ timeSec: a.timeSec, box: { ...a.box } }));

      const carefulRes = await runCarefulAnalysis({
        video,
        videoWidth,
        videoHeight,
        detector,
        timestamps,
        fps,
        anchors,
        cropMultiplier,
        signal,
        onProgress: (info) => {
          const pct = Math.min(
            100,
            Math.round((info.done / Math.max(1, info.total)) * 100)
          );
          analyzeProgressFill.style.width = `${pct}%`;
          analyzeStatus.textContent = `${info.phase} (${pct}%)${formatEtaJa(
            info.etaSec
          )}`;
          analyzeCtx.drawImage(video, 0, 0, videoWidth, videoHeight);
          drawSkeletonOverlay(analyzeCtx, info.landmarks, info.crop, {
            showCrop: true,
            showLabels: false,
            videoWidth,
            videoHeight,
          });
        },
      });
      rawFrames = carefulRes.rawFrames;
      currentCarefulCache = carefulRes.cache;
      elapsedMs = carefulRes.elapsedMs;
      cancelled = carefulRes.cancelled;
    } else {
      currentCarefulCache = null;
      let currentCrop = expandInitialRect(initialBox!, videoWidth, videoHeight);
      let lastFullHeight = currentCrop.height;
      let prevHipCenter: Point2D | null = null;
      let lastFullLandmarks: BodyLandmarks | null = null;
      let consecutiveMisses = 0;
      let detectedCount = 0;

      const startTimeMs = performance.now();
      const first3FrameDurationsMs: number[] = [];

      for (let i = 0; i < timestamps.length; i++) {
      if (signal.aborted) {
        cancelled = true;
        break;
      }

      const frameStartMs = performance.now();
      const t = timestamps[i];
      try {
        await seekVideo(video, t, signal);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          cancelled = true;
          break;
        }
        throw err;
      }

      // 最初のコマは枠中央と比較（4.3 (1)(6)）。それ以降は直前腰＋最終8点コマ＋連続欠損数で判定
      const strangerCtx: StrangerCheckContext = {
        prevHipCenter: i === 0 ? null : prevHipCenter,
        lastFullLandmarks,
        consecutiveMisses,
      };
      let outcome;
      let adoptedCrop = currentCrop;

      if (i === 0) {
        const initRes = await detectInitialOrReselectFrame({
          initialCrop: currentCrop,
          multiplier: cropMultiplier,
          detect: (crop) => detector.detectInCrop(video, crop, null),
        });
        outcome = initRes.outcome;
        adoptedCrop = initRes.crop;
        currentCrop = initRes.crop;
        if (initRes.retried) retryCount++;
        if (outcome.hasAllRequiredJoints) {
          lastFullHeight = adoptedCrop.height;
        }
      } else {
        outcome = await detector.detectInCrop(video, currentCrop, strangerCtx);

        // 4.3 (5) 1点でも欠けたら、同じ中心で1.5倍の枠にして同じコマを1回だけ検出し直す
        if (!outcome.hasAllRequiredJoints) {
          retryCount++;
          const retryCrop = expandCropAroundCenter(
            currentCrop,
            CONFIG.CROP_RETRY_EXPAND_SCALE
          );
          const retryOutcome = await detector.detectInCrop(
            video,
            retryCrop,
            strangerCtx
          );
          if (
            countDetectedJoints(retryOutcome.landmarks) >
            countDetectedJoints(outcome.landmarks)
          ) {
            outcome = retryOutcome;
            adoptedCrop = retryCrop;
          }
        }
      }

      if (outcome.landmarks === null) {
        consecutiveMisses++;
      } else {
        consecutiveMisses = 0;
      }

      if (consecutiveMisses >= CONFIG.MAX_CONSECUTIVE_MISSES) {
        const newBox = await askUserToReselect(t);
        if (!newBox) {
          cancelled = true;
          break;
        }
        currentCrop = expandInitialRect(newBox, videoWidth, videoHeight);
        lastFullHeight = currentCrop.height;
        prevHipCenter = null;
        lastFullLandmarks = null;
        consecutiveMisses = 0;
        // 4.3 (1)(6) 囲み直し直後も最初のコマと同じ2回検出フロー
        const reRes = await detectInitialOrReselectFrame({
          initialCrop: currentCrop,
          multiplier: cropMultiplier,
          detect: (crop) => detector.detectInCrop(video, crop, null),
        });
        outcome = reRes.outcome;
        adoptedCrop = reRes.crop;
        currentCrop = reRes.crop;
        if (reRes.retried) retryCount++;
        if (outcome.hasAllRequiredJoints) {
          lastFullHeight = adoptedCrop.height;
        }
      }

      if (outcome.hasAllRequiredJoints) {
        detectedCount++;
      }

      // 採用した枠をそのコマの cropRect として保存（4.3 (5)）
      rawFrames.push({
        t,
        landmarks: outcome.landmarks,
        cropRect: { ...adoptedCrop },
        hasAllRequiredJoints: outcome.hasAllRequiredJoints,
        keptAsShake: outcome.keptAsShake,
        rejectReason: outcome.rejectReason,
      });

      // 次のコマの切り抜き枠と lastFullHeight を更新（4.3 (4)）
      const nextState = computeNextCropState({
        prevCrop: adoptedCrop,
        landmarks: outcome.landmarks,
        prevHipCenter,
        lastFullHeight,
        multiplier: cropMultiplier,
      });
      currentCrop = nextState.crop;
      lastFullHeight = nextState.lastFullHeight;

      if (outcome.landmarks) {
        const curHip = getHipCenter(outcome.landmarks);
        if (curHip) {
          prevHipCenter = curHip;
        }
        if (outcome.hasAllRequiredJoints) {
          lastFullLandmarks = outcome.landmarks;
        }
      }

      const done = i + 1;
      const pct = Math.round((done / timestamps.length) * 100);
      const elapsedSec = (performance.now() - startTimeMs) / 1000;
      const liveRate = Math.round((detectedCount / done) * 100);

      analyzeProgressFill.style.width = `${pct}%`;
      analyzeStatus.textContent = `${done} / ${timestamps.length} コマ (${pct}%) ・ 経過 ${elapsedSec.toFixed(
        1
      )}秒 ・ 検出率 ${liveRate}%`;

      analyzeCtx.drawImage(video, 0, 0, videoWidth, videoHeight);
      drawSkeletonOverlay(analyzeCtx, outcome.landmarks, currentCrop, {
        showCrop: true,
        showLabels: false,
        videoWidth,
        videoHeight,
      });

      // 最初の3コマの平均が3秒を超えたら「約○分かかります」と出し、続けるか中止するか選ばせる
      if (i < 3) {
        first3FrameDurationsMs.push(performance.now() - frameStartMs);
        if (i === 2 && timestamps.length > 3) {
          const slowCheck = evaluateSlowAnalysisWarning(
            first3FrameDurationsMs,
            timestamps.length
          );
          if (slowCheck.shouldWarn) {
            analyzeSlowText.textContent = `1コマ平均 ${slowCheck.avgSec.toFixed(
              1
            )}秒かかっています。残りを含めて約${
              slowCheck.estimatedMinutes
            }分かかります。続けますか？`;
            analyzeSlowWarn.classList.remove("hidden");
            const shouldContinue = await new Promise<boolean>((resolve) => {
              const cleanup = () => {
                btnSlowContinue.removeEventListener("click", onCont);
                btnSlowCancel.removeEventListener("click", onStop);
                signal.removeEventListener("abort", onStop);
                analyzeSlowWarn.classList.add("hidden");
              };
              const onCont = () => {
                cleanup();
                resolve(true);
              };
              const onStop = () => {
                cleanup();
                resolve(false);
              };
              btnSlowContinue.addEventListener("click", onCont);
              btnSlowCancel.addEventListener("click", onStop);
              signal.addEventListener("abort", onStop);
            });
            if (!shouldContinue) {
              cancelled = true;
              break;
            }
          }
        }
      }

      await new Promise((r) => setTimeout(r, 0));
    }

      elapsedMs = performance.now() - startTimeMs;
    }
    abortController = null;

    if (rawFrames.length === 0) {
      showScreen("setup");
      return;
    }

    const flipRes = fixBriefLeftRightFlips(rawFrames, fps);
    const smoothedFrames = cleanAndSmoothPoseFrames(flipRes.frames, fps);
    const rollRefs: RollRef[] = [];
    const frameMetrics = computeAllFrameMetrics(
      smoothedFrames,
      activeSettings,
      rollRefs
    );
    const autoTurns =
      activeSettings.view === "side" ? [] : detectTurns(frameMetrics);
    const turns = populateTurnValues(
      autoTurns,
      smoothedFrames,
      frameMetrics,
      activeSettings,
      rollRefs
    );
    const summary = summarizeTurns(turns);
    const turnDurationSummary = summarizeTurnDurations(turns);
    const kneeSummary = summarizeKneeAngles(turns);
    const displayOnlySummary = summarizeDisplayOnlyMetrics(turns);
    const detectionRate = computeDetectionRate(
      rawFrames,
      frameMetrics,
      activeSettings.view
    );

    const actualRange = { startSec, endSec: rawFrames[rawFrames.length - 1].t };
    currentRunId = ++runSeq;
    const key = makeRunKey(videoName, startSec, endSec);
    runHistory.push({ runId: currentRunId, key, summary });
    // 同じ動画・範囲の履歴は直近3回分のみ保持
    const sameKeyCount = runHistory.filter((r) => r.key === key).length;
    if (sameKeyCount > 3) {
      const oldestIdx = runHistory.findIndex((r) => r.key === key);
      if (oldestIdx >= 0) runHistory.splice(oldestIdx, 1);
    }

    currentCreatedAt = new Date().toISOString();
    currentAgreed = null;
    currentCoachNote = "";
    currentKeyframeImage = undefined;
    currentKeyframeTurnKey = null;
    inputCoachNote.value = "";
    btnAgreeYes.classList.remove("btn-active");
    btnAgreeNo.classList.remove("btn-active");

    currentResult = {
      sessionId: crypto.randomUUID(),
      videoName,
      videoSize,
      videoWidth,
      videoHeight,
      settings: { ...activeSettings },
      range: actualRange,
      fps,
      rawFrames,
      flipFixedFrames: flipRes.frames,
      flipFixSummary: {
        fixedIntervalCount: flipRes.fixedIntervalCount,
        fixedFrameCount: flipRes.fixedFrameCount,
        suspectIntervals: flipRes.suspectIntervals,
      },
      smoothedFrames,
      rollRefs,
      slopeDeg: null,
      frameMetrics,
      turns,
      summary,
      turnDurationSummary,
      kneeSummary,
      displayOnlySummary,
      detectionRate,
      elapsedMs,
      cancelled,
      delegate: detector.delegate,
      modelVariant: effectiveVariant,
      dtype: detector.dtype,
      mode: analysisMode,
      cropMultiplier,
      retryCount,
    };

    showScreen("result");
    currentFrameIndex = 0;
    inputSwapStart.value = currentResult.range.startSec.toFixed(2);
    inputSwapEnd.value = currentResult.range.endSec.toFixed(2);
    inputTurnStart.value = currentResult.range.startSec.toFixed(2);
    inputTurnEnd.value = Math.min(
      currentResult.range.endSec,
      currentResult.range.startSec + 1.5
    ).toFixed(2);

    refreshResultUI();
    void updateAdviceAndSaveSession();
    void refreshOfflineStatus();
  });

  btnCancelAnalysis.addEventListener("click", () => {
    abortController?.abort();
  });

  // 結果画面の描画
  function refreshResultUI(): void {
    if (!currentResult) return;
    const r = currentResult;
    const isSide = r.settings.view === "side";

    // 結果画面での向き切替ボタンを同期
    btnResViewFront.classList.toggle("btn-active", r.settings.view === "front");
    btnResViewBack.classList.toggle("btn-active", r.settings.view === "back");
    btnResViewSide.classList.toggle("btn-active", r.settings.view === "side");
    resFieldDirection.classList.toggle("hidden", !isSide);
    btnResDirRight.classList.toggle(
      "btn-active",
      r.settings.direction !== "toLeft"
    );
    btnResDirLeft.classList.toggle(
      "btn-active",
      r.settings.direction === "toLeft"
    );

    // 向きの確認（補正後骨格での正面・後ろの肩左右チェック）と大きさの確認
    const mismatch = evaluateViewMismatch(r.flipFixedFrames, r.settings.view);
    if (mismatch.shouldWarn) {
      resViewMismatchWarn.textContent =
        "撮影の向きか、骨格の左右が逆かもしれません";
      resViewMismatchWarn.classList.remove("hidden");
    } else {
      resViewMismatchWarn.classList.add("hidden");
    }

    const smallReport = evaluateSmallSubjectRatio(r.rawFrames, r.videoHeight);
    const mismatchText =
      r.settings.view === "side"
        ? "向きの確認：真横のため対象外"
        : mismatch.ratio === null
          ? "向きの確認：測定不可（両肩がそろったコマなし）"
          : `選んだ向きと合わないコマ：${(mismatch.ratio * 100).toFixed(1)}%（${
              mismatch.mismatchCount
            }/${mismatch.evaluatedCount}コマ）`;
    const smallText =
      smallReport.ratio === null
        ? "大きさの確認（画面の1/3未満）：測定不可"
        : `滑走者の高さが画面の3分の1未満のコマ：${(
            smallReport.ratio * 100
          ).toFixed(1)}%（${smallReport.smallCount}/${
            smallReport.evaluatedCount
          }コマ）`;
    resQualityChecks.innerHTML = `${mismatchText}<br>${smallText}`;

    // ぶれの確認（同じ動画・範囲の最大3回比較）
    renderVarianceTable();

    // 左右別の指標テーブル
    if (isSide) {
      resViewNote.textContent =
        "真横の動画：利用者が付けたターン区間の中央値から ①② を計算します（真横条件外のコマは除外）。";
      const sInner = r.summary["inner-lead"];
      resSummaryTable.innerHTML = `
        <table class="metrics-table">
          <thead>
            <tr><th>指標</th><th>左ターン</th><th>右ターン</th></tr>
          </thead>
          <tbody>
            <tr>
              <td>① 内足の出方<br><small>（脚の長さ=1）</small></td>
              <td class="num">${fmtNum(sInner.left.value, 2)} <small>(${sInner.left.turns}T)</small></td>
              <td class="num">${fmtNum(sInner.right.value, 2)} <small>(${sInner.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>② 膝の角度（左膝 / 右膝）</td>
              <td class="num">左膝 ${fmtNum(r.kneeSummary.left.value, 1, "°")}</td>
              <td class="num">右膝 ${fmtNum(r.kneeSummary.right.value, 1, "°")}</td>
            </tr>
          </tbody>
        </table>
      `;
    } else {
      const hasRoll = r.settings.capture === "pan" && r.rollRefs.length > 0;
      resViewNote.textContent =
        "内足の前後は、真横の動画で測れます。" +
        (hasRoll
          ? " ⑥脚の傾きは指定された基準線 ρ で補正済みです。"
          : " ⑥脚の傾きはカメラの傾きを含む参考値です。");

      const sOuter = r.summary["outer-extend"];
      const sAng = r.summary.angulation;
      const sShin = r.summary.shin;
      const sDur = r.turnDurationSummary;

      resSummaryTable.innerHTML = `
        <table class="metrics-table">
          <thead>
            <tr><th>指標</th><th>左ターン</th><th>右ターン</th></tr>
          </thead>
          <tbody>
            <tr>
              <td>③ 外足の伸び</td>
              <td class="num">${fmtNum(sOuter.left.value, 2)} <small>(${sOuter.left.turns}T)</small></td>
              <td class="num">${fmtNum(sOuter.right.value, 2)} <small>(${sOuter.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>④ くの字の角度</td>
              <td class="num">${fmtNum(sAng.left.value, 1, "°")} <small>(${sAng.left.turns}T)</small></td>
              <td class="num">${fmtNum(sAng.right.value, 1, "°")} <small>(${sAng.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>⑤ すねの角度差</td>
              <td class="num">${fmtNum(sShin.left.value, 1, "°")} <small>(${sShin.left.turns}T)</small></td>
              <td class="num">${fmtNum(sShin.right.value, 1, "°")} <small>(${sShin.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>⑦ ターンの長さ</td>
              <td class="num">${fmtNum(sDur.left.value, 2, "秒")} <small>(${sDur.left.turns}T)</small></td>
              <td class="num">${fmtNum(sDur.right.value, 2, "秒")} <small>(${sDur.right.turns}T)</small></td>
            </tr>
          </tbody>
        </table>
      `;
    }

    // 5.12 表示だけの指標テーブル
    const dOnly = r.displayOnlySummary;
    if (isSide) {
      resDisplayOnlyTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>表示だけの指標（5.12）</th><th>左ターン</th><th>右ターン</th></tr></thead>
          <tbody>
            <tr>
              <td>⑧ 腰に対する足のずれ</td>
              <td class="num">${fmtNum(dOnly.footVsHip.left.value, 2)}</td>
              <td class="num">${fmtNum(dOnly.footVsHip.right.value, 2)}</td>
            </tr>
            <tr>
              <td>⑨ 左右の膝の差（外膝−内膝）</td>
              <td class="num">${fmtNum(dOnly.kneeDiff.left.value, 1, "°")}</td>
              <td class="num">${fmtNum(dOnly.kneeDiff.right.value, 1, "°")}</td>
            </tr>
            <tr>
              <td>⑩ 前後の位置（斜面補正）</td>
              <td class="num">${fmtNum(dOnly.foreAft.left.value, 2)}</td>
              <td class="num">${fmtNum(dOnly.foreAft.right.value, 2)}</td>
            </tr>
          </tbody>
        </table>
      `;
      slopePickArea.classList.remove("hidden");
      slopeDegInfo.textContent =
        r.slopeDeg !== null
          ? `斜面の角度 θ = ${r.slopeDeg.toFixed(1)}°`
          : "斜面の角度 θ 未指定（⑩は測定不可）";
    } else {
      resDisplayOnlyTable.innerHTML = `
        <table class="metrics-table">
          <thead><tr><th>表示だけの指標（5.12）</th><th>左ターン</th><th>右ターン</th></tr></thead>
          <tbody>
            <tr>
              <td>⑫ 肩の傾き（正＝内側が下がる）</td>
              <td class="num">${fmtSignedDeg(dOnly.shoulderTilt.left.value)} <small>(${dOnly.shoulderTilt.left.turns}T)</small></td>
              <td class="num">${fmtSignedDeg(dOnly.shoulderTilt.right.value)} <small>(${dOnly.shoulderTilt.right.turns}T)</small></td>
            </tr>
            <tr>
              <td>⑫ 肩の傾き（左右の平均）</td>
              <td class="num" colspan="2">${fmtSignedDeg(dOnly.shoulderTilt.avg)}</td>
            </tr>
            <tr>
              <td>⑪ リズムのばらつき（4ターン以上）</td>
              <td class="num" colspan="2">${fmtNum(dOnly.rhythmCV, 2)}</td>
            </tr>
          </tbody>
        </table>
        <p class="info-text" style="margin-top: 6px;">
          カメラが傾くと左右に逆向きの差が出ます。平均はその影響を受けにくい値です
        </p>
      `;
      slopePickArea.classList.add("hidden");
    }

    // 検出率・処理時間
    const detectedFrames = r.rawFrames.filter((f) => f.hasAllRequiredJoints).length;
    resDetectionRate.textContent = `${(r.detectionRate * 100).toFixed(1)}%`;
    resDetectionSub.textContent = `${detectedFrames} / ${r.rawFrames.length} コマ`;
    resElapsed.textContent = `${(r.elapsedMs / 1000).toFixed(1)}秒`;
    resElapsedSub.textContent = `${Math.round(
      r.elapsedMs / r.rawFrames.length
    )}ms / コマ（${r.dtype} / ${r.delegate}）`;

    const viewLabel =
      r.settings.view === "side"
        ? `真横(${r.settings.direction === "toLeft" ? "左へ" : "右へ"})`
        : r.settings.view === "front"
          ? "正面"
          : "後ろ";
    resMeta.textContent = `${r.videoName} ・ スキー / ${
      r.settings.capture === "pan" ? "振り撮り" : "追い撮り"
    } / ${viewLabel} ・ ${r.fps}fps ・ ${
      r.mode === "careful" ? "じっくり分析" : "はやい分析"
    } / ${r.modelVariant}（${r.dtype} / ${r.delegate}）`;

    if (r.detectionRate < CONFIG.MIN_DETECTION_RATE) {
      resLowWarning.textContent = `検出率が${Math.round(
        CONFIG.MIN_DETECTION_RATE * 100
      )}%未満です（5.11）。撮り直しや切り抜き倍率の見直しをお試しください。`;
      resLowWarning.classList.remove("hidden");
    } else {
      resLowWarning.classList.add("hidden");
    }

    // 失敗原因の内訳
    const partialFrames = r.rawFrames.filter(
      (f) => f.landmarks !== null && !f.hasAllRequiredJoints
    ).length;
    const notDetectedFrames = r.rawFrames.filter(
      (f) => f.landmarks === null && f.rejectReason === "notDetected"
    ).length;
    const hipDriftFrames = r.rawFrames.filter(
      (f) => f.landmarks === null && f.rejectReason === "hipDrift"
    ).length;
    const shakeKeptFrames = r.rawFrames.filter((f) => f.keptAsShake).length;
    resDiagSummary.textContent = `内訳: 全8部位OK ${detectedFrames} ／ 一部欠け ${partialFrames} ／ 未検出 ${notDetectedFrames} ／ 別人判定 ${hipDriftFrames} ／ 揺れと判断して残した ${shakeKeptFrames}コマ ／ 検出し直し ${r.retryCount}コマ`;

    // 別人と判定した時刻の範囲をまとめ、クリックでその場面に移れるボタンを出す
    const strangerRanges: { startSec: number; endSec: number; count: number }[] = [];
    for (const f of r.rawFrames) {
      if (f.landmarks === null && f.rejectReason === "hipDrift") {
        const prev = strangerRanges[strangerRanges.length - 1];
        if (prev && f.t - prev.endSec <= 1.5 / r.fps + 1e-6) {
          prev.endSec = f.t;
          prev.count++;
        } else {
          strangerRanges.push({ startSec: f.t, endSec: f.t, count: 1 });
        }
      }
    }
    if (strangerRanges.length === 0) {
      resStrangerRanges.innerHTML = "";
    } else {
      resStrangerRanges.innerHTML =
        `<span class="info-text" style="margin: 0;">別人判定の場面：</span>` +
        strangerRanges
          .map(
            (sr) =>
              `<button type="button" data-jump-sec="${sr.startSec}">${sr.startSec.toFixed(
                1
              )}〜${sr.endSec.toFixed(1)}秒（${sr.count}コマ）</button>`
          )
          .join("");
    }

    // 見えなかった時間（landmarks === null の連続区間）と「ここを囲んで直す」ボタン
    const missingRanges: { startSec: number; endSec: number; count: number }[] = [];
    for (const f of r.rawFrames) {
      if (f.landmarks === null) {
        const prev = missingRanges[missingRanges.length - 1];
        if (prev && f.t - prev.endSec <= 1.5 / r.fps + 1e-6) {
          prev.endSec = f.t;
          prev.count++;
        } else {
          missingRanges.push({ startSec: f.t, endSec: f.t, count: 1 });
        }
      }
    }
    if (missingRanges.length === 0) {
      resMissingRanges.innerHTML = "";
    } else {
      const canRepair = r.mode === "careful" && currentCarefulCache !== null;
      resMissingRanges.innerHTML =
        `<span class="info-text" style="margin: 0;">見えなかった時間：</span>` +
        missingRanges
          .map((mr) => {
            const mid = (mr.startSec + mr.endSec) / 2;
            const rangeLbl = `${mr.startSec.toFixed(1)}〜${mr.endSec.toFixed(1)}秒（${mr.count}コマ）`;
            return canRepair
              ? `<button type="button" data-repair-sec="${mid}">${rangeLbl} ここを囲んで直す</button>`
              : `<button type="button" data-jump-sec="${mr.startSec}">${rangeLbl}</button>`;
          })
          .join("");
    }

    const jointLabels: [JointName, string][] = [
      ["leftShoulder", "左肩"],
      ["rightShoulder", "右肩"],
      ["leftHip", "左腰"],
      ["rightHip", "右腰"],
      ["leftKnee", "左膝"],
      ["rightKnee", "右膝"],
      ["leftAnkle", "左足首"],
      ["rightAnkle", "右足首"],
    ];
    const validFrames = r.rawFrames.filter((f) => f.landmarks !== null);
    if (validFrames.length > 0) {
      resDiagJoints.textContent =
        "部位別欠け: " +
        jointLabels
          .map(
            ([k, lbl]) =>
              `${lbl}:${validFrames.filter((f) => f.landmarks![k] === null).length}`
          )
          .join(" / ");
    } else {
      resDiagJoints.textContent = "";
    }

    // グラフタイトル・注記
    chartTitle.textContent = isSide
      ? "足の前後差の推移（正=右足が前・クリックで移動）"
      : "⑥ 脚の傾きの推移（正=右ターン・クリックで移動）";
    chartNote.textContent = isSide
      ? "真横に近いコマのみプロットされます。"
      : r.settings.capture === "pan" && r.rollRefs.length > 0
        ? `カメラの傾き ρ を ${r.rollRefs.length} 点で補正済み`
        : "カメラの傾きを含む参考値（ρ = 0）";

    // ρ 指定カード（振り撮り・正面/後ろのみ）
    const canPickRoll = r.settings.capture === "pan" && !isSide;
    cardRollRef.classList.toggle("hidden", !canPickRoll);
    if (canPickRoll) {
      renderRollRefList();
    }

    // 左右反転の自動補正結果と疑い区間を表示
    const ff = r.flipFixSummary;
    flipFixSummaryEl.textContent = `自動補正：${ff.fixedIntervalCount}回（${ff.fixedFrameCount}コマ）を修正 ／ 未修正の疑い区間：${ff.suspectIntervals.length}件`;
    if (ff.suspectIntervals.length === 0) {
      flipSuspectListEl.innerHTML = "";
    } else {
      flipSuspectListEl.innerHTML = ff.suspectIntervals
        .map((s, idx) => {
          const grp = s.group === "upper" ? "肩・腰" : "膝・足首";
          const reason = s.reason === "tooLong" ? "0.2秒超" : "先頭・末尾";
          return `
            <div class="turn-item">
              <div class="turn-item-header">
                <span><strong>${grp}</strong> ${s.startSec.toFixed(2)}〜${s.endSec.toFixed(2)}秒（${s.frameCount}コマ・${reason}）</span>
              </div>
              <div class="turn-item-actions">
                <button type="button" data-suspect-idx="${idx}">手動入替に時刻を入れる</button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    // ターン一覧
    turnHelpText.textContent = isSide
      ? "真横の動画では自動検出されないため、下のフォームから各ターン（左／右）を追加してください。"
      : `自動検出 ${r.turns.filter((t) => t.source === "auto").length} ターン。誤検出があれば左右切替・削除・手動追加できます。`;
    renderTurnList();

    resultSeek.min = "0";
    resultSeek.max = String(Math.max(0, r.smoothedFrames.length - 1));
    void renderResultFrame(currentFrameIndex);
  }

  function renderTurnList(): void {
    if (!currentResult) return;
    const r = currentResult;
    const isSide = r.settings.view === "side";

    // 結果画面での向き切替ボタンを同期
    btnResViewFront.classList.toggle("btn-active", r.settings.view === "front");
    btnResViewBack.classList.toggle("btn-active", r.settings.view === "back");
    btnResViewSide.classList.toggle("btn-active", r.settings.view === "side");
    resFieldDirection.classList.toggle("hidden", !isSide);
    btnResDirRight.classList.toggle(
      "btn-active",
      r.settings.direction !== "toLeft"
    );
    btnResDirLeft.classList.toggle(
      "btn-active",
      r.settings.direction === "toLeft"
    );

    // 向きの確認（補正後骨格での正面・後ろの肩左右チェック）と大きさの確認
    const mismatch = evaluateViewMismatch(r.flipFixedFrames, r.settings.view);
    if (mismatch.shouldWarn) {
      resViewMismatchWarn.textContent =
        "撮影の向きか、骨格の左右が逆かもしれません";
      resViewMismatchWarn.classList.remove("hidden");
    } else {
      resViewMismatchWarn.classList.add("hidden");
    }

    const smallReport = evaluateSmallSubjectRatio(r.rawFrames, r.videoHeight);
    const mismatchText =
      r.settings.view === "side"
        ? "向きの確認：真横のため対象外"
        : mismatch.ratio === null
          ? "向きの確認：測定不可（両肩がそろったコマなし）"
          : `選んだ向きと合わないコマ：${(mismatch.ratio * 100).toFixed(1)}%（${
              mismatch.mismatchCount
            }/${mismatch.evaluatedCount}コマ）`;
    const smallText =
      smallReport.ratio === null
        ? "大きさの確認（画面の1/3未満）：測定不可"
        : `滑走者の高さが画面の3分の1未満のコマ：${(
            smallReport.ratio * 100
          ).toFixed(1)}%（${smallReport.smallCount}/${
            smallReport.evaluatedCount
          }コマ）`;
    resQualityChecks.innerHTML = `${mismatchText}<br>${smallText}`;

    // ぶれの確認（同じ動画・範囲の最大3回比較）
    renderVarianceTable();

    if (r.turns.length === 0) {
      turnListEl.innerHTML = `<p class="info-text">ターンがありません。</p>`;
      return;
    }

    turnListEl.innerHTML = r.turns
      .map((turn, idx) => {
        const badgeClass = !turn.measurable
          ? "turn-badge-muted"
          : turn.side === "right"
            ? "turn-badge-right"
            : "turn-badge-left";
        const sideText = turn.side === "right" ? "右ターン" : "左ターン";
        const dur = (turn.durationSec ?? turn.endSec - turn.startSec).toFixed(2);
        const srcText = turn.source === "auto" ? "自動" : "手動";

        let detail = "";
        if (!turn.measurable) {
          detail = "測定不可（欠損が20%超または境界が欠損）";
        } else if (isSide) {
          detail = `①内足:${fmtNum(turn.values["inner-lead"], 2)} ／ ②左膝:${fmtNum(
            turn.kneeLeft,
            0,
            "°"
          )}・右膝:${fmtNum(turn.kneeRight, 0, "°")}`;
        } else {
          detail = `③伸び:${fmtNum(turn.values["outer-extend"], 2)} ／ ④くの字:${fmtNum(
            turn.values.angulation,
            1,
            "°"
          )} ／ ⑤すね差:${fmtNum(turn.values.shin, 1, "°")} ／ ⑫肩傾き:${fmtSignedDeg(
            turn.shoulderTilt
          )}`;
        }

        return `
          <div class="turn-item" data-turn-idx="${idx}">
            <div class="turn-item-header">
              <span>
                <span class="turn-badge ${badgeClass}">#${idx + 1} ${sideText}</span>
                <strong>${turn.startSec.toFixed(2)}〜${turn.endSec.toFixed(2)}秒</strong>
                （${dur}秒・${srcText}）
              </span>
            </div>
            <div class="info-text" style="margin: 4px 0 0 0;">${detail}</div>
            <div class="turn-item-actions">
              <button type="button" data-action="jump" data-idx="${idx}">場面を見る</button>
              <button type="button" data-action="flip" data-idx="${idx}">左右を切替</button>
              <button type="button" data-action="delete" data-idx="${idx}">削除</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  turnListEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const btn = target.closest<HTMLButtonElement>("button[data-action]");
    if (!btn || !currentResult) return;

    const action = btn.dataset.action;
    const idx = parseInt(btn.dataset.idx ?? "-1", 10);
    if (idx < 0 || idx >= currentResult.turns.length) return;

    if (action === "jump") {
      stopPlayback();
      const turn = currentResult.turns[idx];
      const midT = (turn.startSec + turn.endSec) / 2;
      const nearest = findNearestFrameIndex(midT);
      void renderResultFrame(nearest);
    } else if (action === "flip") {
      const updated = currentResult.turns.map((t, i) =>
        i === idx
          ? {
              ...t,
              side: (t.side === "right" ? "left" : "right") as Side,
              source: "manual" as const,
            }
          : t
      );
      recomputeAnalysis(
        currentResult.rawFrames,
        currentResult.rollRefs,
        updated,
        false
      );
    } else if (action === "delete") {
      const updated = currentResult.turns.filter((_, i) => i !== idx);
      recomputeAnalysis(
        currentResult.rawFrames,
        currentResult.rollRefs,
        updated,
        false
      );
    }
  });

  // ターン手動追加
  btnAddTurnLeft.addEventListener("click", () => {
    addTurnSide = "left";
    btnAddTurnLeft.classList.add("btn-active");
    btnAddTurnRight.classList.remove("btn-active");
  });
  btnAddTurnRight.addEventListener("click", () => {
    addTurnSide = "right";
    btnAddTurnRight.classList.add("btn-active");
    btnAddTurnLeft.classList.remove("btn-active");
  });
  btnSetTurnStart.addEventListener("click", () => {
    if (!currentResult) return;
    const t = currentResult.smoothedFrames[currentFrameIndex]?.t ?? 0;
    inputTurnStart.value = t.toFixed(2);
  });
  btnSetTurnEnd.addEventListener("click", () => {
    if (!currentResult) return;
    const t = currentResult.smoothedFrames[currentFrameIndex]?.t ?? 0;
    inputTurnEnd.value = t.toFixed(2);
  });
  btnAddTurnSubmit.addEventListener("click", () => {
    if (!currentResult) return;
    const s = parseFloat(inputTurnStart.value);
    const e = parseFloat(inputTurnEnd.value);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return;
    const newTurn: Turn = {
      side: addTurnSide,
      startSec: s,
      endSec: e,
      source: "manual",
      measurable: true,
      values: {},
    };
    const updated = [...currentResult.turns, newTurn].sort(
      (a, b) => a.startSec - b.startSec
    );
    recomputeAnalysis(
      currentResult.rawFrames,
      currentResult.rollRefs,
      updated,
      false
    );
  });

  // カメラ傾き ρ 指定（5.8）
  function exitRollPickMode(): void {
    rollPickMode = false;
    rollBottomPt = null;
    slopePickMode = false;
    slopePt1 = null;
    rollPickBanner.classList.add("hidden");
    btnToggleRollPick.textContent = "この時刻で垂直の基準線を指定する";
    btnToggleRollPick.classList.remove("btn-primary");
    btnToggleSlopePick.textContent = "⑩ 斜面の角度 θ を動画上で2点指定する";
    btnToggleSlopePick.classList.remove("btn-primary");
  }

  function renderRollRefList(): void {
    if (!currentResult) return;
    if (currentResult.rollRefs.length === 0) {
      rollRefList.innerHTML = `<p class="info-text">未指定（ρ = 0 として参考値表示中）</p>`;
      return;
    }
    rollRefList.innerHTML = currentResult.rollRefs
      .map(
        (ref, idx) =>
          `<span class="roll-ref-chip">${ref.t.toFixed(2)}秒: ${ref.deg.toFixed(
            1
          )}° <button type="button" data-del-roll="${idx}">×</button></span>`
      )
      .join("");
  }

  rollRefList.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-del-roll]"
    );
    if (!btn || !currentResult) return;
    const idx = parseInt(btn.dataset.delRoll ?? "-1", 10);
    const updated = currentResult.rollRefs.filter((_, i) => i !== idx);
    recomputeAnalysis(currentResult.rawFrames, updated, null, true);
  });

  btnToggleRollPick.addEventListener("click", () => {
    if (!currentResult) return;
    if (rollPickMode) {
      exitRollPickMode();
      void renderResultFrame(currentFrameIndex);
      return;
    }
    stopPlayback();
    rollPickMode = true;
    rollBottomPt = null;
    rollPickBanner.textContent =
      "1点目：動画上でまっすぐ立っている物（支柱など）の「下端」をクリックしてください。";
    rollPickBanner.classList.remove("hidden");
    btnToggleRollPick.textContent = "基準線の指定をキャンセル";
    btnToggleRollPick.classList.add("btn-primary");
  });

  btnToggleSlopePick.addEventListener("click", () => {
    if (!currentResult) return;
    if (slopePickMode) {
      exitRollPickMode();
      void renderResultFrame(currentFrameIndex);
      return;
    }
    stopPlayback();
    exitRollPickMode();
    slopePickMode = true;
    slopePt1 = null;
    rollPickBanner.textContent =
      "1点目：斜面に沿った1点目をクリックしてください。";
    rollPickBanner.classList.remove("hidden");
    btnToggleSlopePick.textContent = "斜面角の指定をキャンセル";
    btnToggleSlopePick.classList.add("btn-primary");
  });

  resultCanvas.addEventListener("click", (e) => {
    if ((!rollPickMode && !slopePickMode) || !currentResult) return;
    const canvasPt = clientToCanvasCoords(resultCanvas, e.clientX, e.clientY);
    // 拡大表示中でも元動画の座標に直して傾きを計算する
    const vr = lastResultViewRect ?? {
      x: 0,
      y: 0,
      width: currentResult.videoWidth,
      height: currentResult.videoHeight,
    };
    const pt: Point2D = {
      x: vr.x + (canvasPt.x / Math.max(1, resultCanvas.width)) * vr.width,
      y: vr.y + (canvasPt.y / Math.max(1, resultCanvas.height)) * vr.height,
    };

    if (slopePickMode) {
      if (!slopePt1) {
        slopePt1 = pt;
        rollPickBanner.textContent =
          "2点目：斜面に沿った2点目（進む方向側）をクリックしてください。";
        const ctx = resultCanvas.getContext("2d")!;
        ctx.beginPath();
        ctx.arc(canvasPt.x, canvasPt.y, 7, 0, Math.PI * 2);
        ctx.fillStyle = "#f59e0b";
        ctx.fill();
        return;
      }
      const dir = currentResult.settings.direction === "toLeft" ? -1 : 1;
      const dxForward = (pt.x - slopePt1.x) * dir;
      const dyDown = pt.y - slopePt1.y;
      const sign = dxForward >= 0 ? 1 : -1;
      const slopeDeg =
        (Math.atan2(dyDown * sign, Math.abs(dxForward)) * 180) / Math.PI;
      exitRollPickMode();
      recomputeAnalysis(
        currentResult.rawFrames,
        currentResult.rollRefs,
        currentResult.turns,
        false,
        slopeDeg
      );
      return;
    }

    if (!rollBottomPt) {
      rollBottomPt = pt;
      rollPickBanner.textContent =
        "2点目：同じ物の「上端」をクリックしてください。";
      const ctx = resultCanvas.getContext("2d")!;
      ctx.beginPath();
      ctx.arc(canvasPt.x, canvasPt.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = "#10b981";
      ctx.fill();
      return;
    }

    const deg = tiltDeg(rollBottomPt, pt);
    const t = currentResult.smoothedFrames[currentFrameIndex]?.t ?? 0;
    const updated = [...currentResult.rollRefs, { t, deg }].sort(
      (a, b) => a.t - b.t
    );
    exitRollPickMode();
    recomputeAnalysis(currentResult.rawFrames, updated, null, true);
  });

  resStrangerRanges.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-jump-sec]"
    );
    if (!btn || !currentResult) return;
    const sec = parseFloat(btn.dataset.jumpSec ?? "0");
    if (!Number.isFinite(sec)) return;
    stopPlayback();
    void renderResultFrame(findNearestFrameIndex(sec));
  });

  resMissingRanges.addEventListener("click", async (e) => {
    const repairBtn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-repair-sec]"
    );
    if (repairBtn && currentResult && currentCarefulCache) {
      const sec = parseFloat(repairBtn.dataset.repairSec ?? "0");
      if (!Number.isFinite(sec)) return;
      stopPlayback();
      repairTimeSec = sec;
      repairBox = null;
      repairZoomed = false;
      btnRepairZoom.classList.remove("btn-active");
      btnRepairZoom.textContent = "拡大（×2）";
      btnRepairRun.disabled = true;
      repairMessage.textContent = `時刻 ${repairTimeSec.toFixed(
        1
      )}秒：本人を囲んでください（タップで前の囲みサイズを引き継げます）`;
      showScreen("repair");
      await seekVideo(video, repairTimeSec);
      drawRepairFrame();
      return;
    }
    const jumpBtn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-jump-sec]"
    );
    if (jumpBtn && currentResult) {
      const sec = parseFloat(jumpBtn.dataset.jumpSec ?? "0");
      if (!Number.isFinite(sec)) return;
      stopPlayback();
      void renderResultFrame(findNearestFrameIndex(sec));
    }
  });

  // 疑い区間の時刻を手動入替欄にセットし、開始時刻へ移動する
  flipSuspectListEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-suspect-idx]"
    );
    if (!btn || !currentResult) return;
    const idx = parseInt(btn.dataset.suspectIdx ?? "-1", 10);
    const target = currentResult.flipFixSummary.suspectIntervals[idx];
    if (!target) return;
    inputSwapStart.value = target.startSec.toFixed(2);
    inputSwapEnd.value = target.endSec.toFixed(2);
    stopPlayback();
    void renderResultFrame(findNearestFrameIndex(target.startSec));
  });

  // 左右の入れ替え（5.3）
  btnSetSwapStart.addEventListener("click", () => {
    if (!currentResult) return;
    const t = currentResult.smoothedFrames[currentFrameIndex]?.t ?? 0;
    inputSwapStart.value = t.toFixed(2);
  });
  btnSetSwapEnd.addEventListener("click", () => {
    if (!currentResult) return;
    const t = currentResult.smoothedFrames[currentFrameIndex]?.t ?? 0;
    inputSwapEnd.value = t.toFixed(2);
  });
  btnSwapAllRange.addEventListener("click", () => {
    if (!currentResult) return;
    inputSwapStart.value = currentResult.range.startSec.toFixed(2);
    inputSwapEnd.value = currentResult.range.endSec.toFixed(2);
  });
  btnSwapApply.addEventListener("click", () => {
    if (!currentResult) return;
    const s = parseFloat(inputSwapStart.value);
    const e = parseFloat(inputSwapEnd.value);
    if (!Number.isFinite(s) || !Number.isFinite(e)) return;
    const swapped = swapLeftRightInRange(currentResult.rawFrames, s, e);
    const reDetect = currentResult.settings.view !== "side";
    recomputeAnalysis(
      swapped,
      currentResult.rollRefs,
      reDetect ? null : currentResult.turns,
      reDetect
    );
  });

  // グラフクリックで動画シーク
  metricsChart.addEventListener("click", (e) => {
    if (!currentResult) return;
    const rect = metricsChart.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const plotW = Math.max(
      1,
      rect.width - lastChartBounds.padLeft - lastChartBounds.padRight
    );
    const ratio = Math.max(
      0,
      Math.min(1, (x - lastChartBounds.padLeft) / plotW)
    );
    const targetT =
      lastChartBounds.minT +
      ratio * (lastChartBounds.maxT - lastChartBounds.minT);
    stopPlayback();
    void renderResultFrame(findNearestFrameIndex(targetT));
  });

  function findNearestFrameIndex(targetT: number): number {
    if (!currentResult || currentResult.smoothedFrames.length === 0) return 0;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < currentResult.smoothedFrames.length; i++) {
      const diff = Math.abs(currentResult.smoothedFrames[i].t - targetT);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  async function renderResultFrame(index: number): Promise<void> {
    if (!currentResult || isSeekingResult) return;
    const clamped = Math.max(
      0,
      Math.min(currentResult.smoothedFrames.length - 1, index)
    );
    currentFrameIndex = clamped;
    resultSeek.value = String(clamped);

    const frame = chkShowCorrected.checked
      ? currentResult.smoothedFrames[clamped]
      : currentResult.rawFrames[clamped];
    const fm = currentResult.frameMetrics[clamped];

    isSeekingResult = true;
    try {
      await seekVideo(video, frame.t);
      resultCanvas.width = currentResult.videoWidth;
      resultCanvas.height = currentResult.videoHeight;
      const ctx = resultCanvas.getContext("2d")!;

      const viewRect: Rect = chkZoomSkier.checked
        ? computeZoomViewRect({
            landmarks: frame.landmarks,
            cropRect: frame.cropRect,
            videoWidth: currentResult.videoWidth,
            videoHeight: currentResult.videoHeight,
            targetHeightRatio: 0.7,
          })
        : {
            x: 0,
            y: 0,
            width: currentResult.videoWidth,
            height: currentResult.videoHeight,
          };
      lastResultViewRect = viewRect;

      ctx.drawImage(
        video,
        viewRect.x,
        viewRect.y,
        viewRect.width,
        viewRect.height,
        0,
        0,
        resultCanvas.width,
        resultCanvas.height
      );

      const drawLandmarks = chkZoomSkier.checked
        ? mapLandmarksToView(
            frame.landmarks,
            viewRect,
            resultCanvas.width,
            resultCanvas.height
          )
        : frame.landmarks;
      const drawCrop = chkZoomSkier.checked
        ? mapRectToView(
            frame.cropRect,
            viewRect,
            resultCanvas.width,
            resultCanvas.height
          )
        : frame.cropRect;

      drawSkeletonOverlay(ctx, drawLandmarks, drawCrop, {
        showCrop: chkShowCrop.checked,
        showLabels: chkShowLabels.checked,
        dotSize,
        videoWidth: resultCanvas.width,
        videoHeight: resultCanvas.height,
      });

      const metricSnippet =
        currentResult.settings.view === "side"
          ? `前後差:${fmtNum(fm.footGap, 2)} / 左膝:${fmtNum(
              fm.kneeLeft,
              0,
              "°"
            )} / 右膝:${fmtNum(fm.kneeRight, 0, "°")}${
              fm.isSideAligned === false ? "（真横外）" : ""
            }`
          : `脚傾き:${fmtNum(fm.legLean, 1, "°")} / 伸び:${fmtNum(
              fm.outerExtend,
              2
            )} / くの字:${fmtNum(fm.angulation, 1, "°")} / すね差:${fmtNum(
              fm.shin,
              1,
              "°"
            )}`;

      resultFrameInfo.textContent = `コマ ${clamped + 1}/${
        currentResult.smoothedFrames.length
      } ・ ${frame.t.toFixed(2)}秒 ・ ${metricSnippet}`;

      lastChartBounds = drawMetricsChart(metricsChart, {
        frames: currentResult.frameMetrics,
        turns: currentResult.turns,
        view: currentResult.settings.view,
        currentTimeSec: frame.t,
      });
    } finally {
      isSeekingResult = false;
    }
  }

  function stopPlayback(): void {
    isPlaying = false;
    if (playTimerId !== null) {
      window.clearTimeout(playTimerId);
      playTimerId = null;
    }
    btnPlayPause.textContent = "再生";
  }

  function scheduleNextFrame(): void {
    if (!isPlaying || !currentResult) return;
    const intervalMs = Math.max(
      16,
      Math.round(1000 / (currentResult.fps * playbackSpeed))
    );
    playTimerId = window.setTimeout(async () => {
      if (!isPlaying || !currentResult) return;
      const next =
        currentFrameIndex + 1 < currentResult.smoothedFrames.length
          ? currentFrameIndex + 1
          : 0;
      await renderResultFrame(next);
      scheduleNextFrame();
    }, intervalMs);
  }

  btnPlayPause.addEventListener("click", () => {
    if (!currentResult) return;
    if (isPlaying) {
      stopPlayback();
    } else {
      isPlaying = true;
      btnPlayPause.textContent = "一時停止";
      scheduleNextFrame();
    }
  });

  btnPrevFrame.addEventListener("click", () => {
    stopPlayback();
    void renderResultFrame(currentFrameIndex - 1);
  });

  btnNextFrame.addEventListener("click", () => {
    stopPlayback();
    void renderResultFrame(currentFrameIndex + 1);
  });

  resultSeek.addEventListener("input", () => {
    stopPlayback();
    void renderResultFrame(parseInt(resultSeek.value, 10));
  });

  chkZoomSkier.addEventListener("change", () => {
    void renderResultFrame(currentFrameIndex);
  });

  function setDotSize(preset: DotSizePreset, activeBtn: HTMLButtonElement): void {
    dotSize = preset;
    for (const btn of [btnDotSmall, btnDotMedium, btnDotLarge]) {
      btn.classList.toggle("btn-active", btn === activeBtn);
    }
    void renderResultFrame(currentFrameIndex);
  }
  btnDotSmall.addEventListener("click", () => setDotSize("small", btnDotSmall));
  btnDotMedium.addEventListener("click", () => setDotSize("medium", btnDotMedium));
  btnDotLarge.addEventListener("click", () => setDotSize("large", btnDotLarge));

  chkShowCorrected.addEventListener("change", () => {
    void renderResultFrame(currentFrameIndex);
  });
  chkShowCrop.addEventListener("change", () => {
    void renderResultFrame(currentFrameIndex);
  });
  chkShowLabels.addEventListener("change", () => {
    void renderResultFrame(currentFrameIndex);
  });

  function setSpeed(speed: number, activeBtn: HTMLButtonElement): void {
    playbackSpeed = speed;
    for (const btn of [btnSpeed025, btnSpeed050, btnSpeed100]) {
      btn.classList.toggle("btn-active", btn === activeBtn);
    }
  }
  btnSpeed025.addEventListener("click", () => setSpeed(0.25, btnSpeed025));
  btnSpeed050.addEventListener("click", () => setSpeed(0.5, btnSpeed050));
  btnSpeed100.addEventListener("click", () => setSpeed(1.0, btnSpeed100));

  // 結果画面での向き・進行方向の変更（骨格検出をやり直さず、指標とターンだけ再計算）
  function changeResultView(newView: ViewType): void {
    if (!currentResult || currentResult.settings.view === newView) return;
    currentResult = {
      ...currentResult,
      settings: { ...currentResult.settings, view: newView },
    };
    recomputeAnalysis(currentResult.rawFrames, currentResult.rollRefs, null, true);
  }
  btnResViewFront.addEventListener("click", () => changeResultView("front"));
  btnResViewBack.addEventListener("click", () => changeResultView("back"));
  btnResViewSide.addEventListener("click", () => changeResultView("side"));

  btnResDirRight.addEventListener("click", () => {
    if (!currentResult || currentResult.settings.direction === "toRight") return;
    currentResult = {
      ...currentResult,
      settings: { ...currentResult.settings, direction: "toRight" },
    };
    recomputeAnalysis(
      currentResult.rawFrames,
      currentResult.rollRefs,
      currentResult.turns,
      false
    );
  });
  btnResDirLeft.addEventListener("click", () => {
    if (!currentResult || currentResult.settings.direction === "toLeft") return;
    currentResult = {
      ...currentResult,
      settings: { ...currentResult.settings, direction: "toLeft" },
    };
    recomputeAnalysis(
      currentResult.rawFrames,
      currentResult.rollRefs,
      currentResult.turns,
      false
    );
  });

  // ぶれの確認テーブル描画
  function renderVarianceTable(): void {
    if (!currentResult) return;
    const key = makeRunKey(currentResult.videoName, startSec, endSec);
    const matchingRuns = runHistory.filter((r) => r.key === key).slice(-3);

    varianceNote.textContent =
      matchingRuns.length < 3
        ? `同じ動画・範囲で ${matchingRuns.length} / 3 回分を記録中。囲み方を変えて再分析すると3回並べて比較できます。`
        : "同じ動画・範囲の直近3回分を比較しています（意味のある差の半分を超えると印が付きます）。";

    const rows = buildVarianceRows(
      matchingRuns.map((r) => r.summary),
      currentResult.settings.view
    );

    const metricLabel = (id: MetricId): { name: string; digits: number; unit: string } => {
      switch (id) {
        case "inner-lead":
          return { name: "① 内足の出方", digits: 2, unit: "" };
        case "outer-extend":
          return { name: "③ 外足の伸び", digits: 2, unit: "" };
        case "angulation":
          return { name: "④ くの字の角度", digits: 1, unit: "°" };
        case "shin":
          return { name: "⑤ すねの角度差", digits: 1, unit: "°" };
      }
    };

    const bodyHtml = rows
      .map((row) => {
        const meta = metricLabel(row.metric);
        const sideLbl = row.side === "left" ? "左" : "右";
        const c1 = fmtNum(row.values[0], meta.digits, meta.unit);
        const c2 = fmtNum(row.values[1], meta.digits, meta.unit);
        const c3 = fmtNum(row.values[2], meta.digits, meta.unit);
        const spreadStr = fmtNum(row.spread, meta.digits, meta.unit);
        const halfStr = `${row.halfThreshold.toFixed(meta.digits === 2 ? 2 : 1)}${meta.unit}`;
        const statusCell =
          row.spread === null
            ? `<span class="unmeasurable-text">比較不足</span>`
            : row.exceedsHalf
              ? `<span class="variance-flag">⚠ 半分超(&gt;${halfStr})</span>`
              : `<span class="variance-ok">OK(&le;${halfStr})</span>`;

        return `
          <tr class="${row.exceedsHalf ? "variance-warn-row" : ""}">
            <td>${meta.name}（${sideLbl}）</td>
            <td class="num">${c1}</td>
            <td class="num">${c2}</td>
            <td class="num">${c3}</td>
            <td class="num">${spreadStr}</td>
            <td>${statusCell}</td>
          </tr>
        `;
      })
      .join("");

    varianceTableWrap.innerHTML = `
      <table class="metrics-table">
        <thead>
          <tr>
            <th>指標（左右）</th>
            <th>1回目</th>
            <th>2回目</th>
            <th>3回目</th>
            <th>最大−最小</th>
            <th>基準の半分</th>
          </tr>
        </thead>
        <tbody>${bodyHtml}</tbody>
      </table>
    `;
  }

  btnClearVariance.addEventListener("click", () => {
    if (!currentResult) return;
    const key = makeRunKey(currentResult.videoName, startSec, endSec);
    runHistory = runHistory.filter((r) => r.key !== key);
    renderVarianceTable();
  });

  btnOpenVerify.addEventListener("click", () => {
    if (!currentResult) return;
    showScreen("verify");
    void runSkeletonVerificationView(screenVerify, {
      video,
      rawFrames: currentResult.rawFrames,
      correctedFrames: currentResult.flipFixedFrames,
      analyzedModel: currentResult.modelVariant,
      vitposeDtype,
      fps: currentResult.fps,
      detector,
      dotSize,
      onBack: () => {
        showScreen("result");
        void renderResultFrame(currentFrameIndex);
      },
    });
  });

  btnOpenMobileCompare.addEventListener("click", () => {
    if (!currentResult) return;
    showScreen("verify");
    void runMobileDtypeComparisonView(screenVerify, {
      video,
      rawFrames: currentResult.rawFrames,
      detector,
      onBack: () => {
        showScreen("result");
        void renderResultFrame(currentFrameIndex);
      },
    });
  });

  btnRetrySame.addEventListener("click", async () => {
    selectedView = null;
    syncSettingsUI();
    showScreen("setup");
    await seekVideo(video, startSec);
    drawSetupFrame();
    updateStartButton();
  });

  btnNewVideo.addEventListener("click", () => {
    selectedView = null;
    syncSettingsUI();
    showScreen("setup");
    fileInput.value = "";
    fileInput.click();
  });

  btnAdviceJump.addEventListener("click", () => {
    if (!currentResult) return;
    const idx = parseInt(btnAdviceJump.dataset.turnIdx ?? "-1", 10);
    if (idx < 0 || idx >= currentResult.turns.length) return;
    stopPlayback();
    const turn = currentResult.turns[idx];
    const midT = (turn.startSec + turn.endSec) / 2;
    void renderResultFrame(findNearestFrameIndex(midT));
  });

  btnAgreeYes.addEventListener("click", () => {
    currentAgreed = true;
    btnAgreeYes.classList.add("btn-active");
    btnAgreeNo.classList.remove("btn-active");
    void updateAdviceAndSaveSession();
  });

  btnAgreeNo.addEventListener("click", () => {
    currentAgreed = false;
    btnAgreeNo.classList.add("btn-active");
    btnAgreeYes.classList.remove("btn-active");
    void updateAdviceAndSaveSession();
  });

  inputCoachNote.addEventListener("change", () => {
    currentCoachNote = sanitizeCoachNote(inputCoachNote.value);
    if (inputCoachNote.value !== currentCoachNote) {
      inputCoachNote.value = currentCoachNote;
    }
    void updateAdviceAndSaveSession();
  });

  // 6.7 この滑りを相談（コピー）
  btnCopySingleAi.addEventListener("click", () => {
    if (!currentSavedSession) return;
    const text = buildSingleConsultationText(currentSavedSession, currentBaseline);
    void copyTextWithFallback(text, singleCopyStatus, singleCopyFallback);
  });

  // 6.7 今日のまとめを相談（コピー・端末の現地日付で判定）
  btnCopyDailyAi.addEventListener("click", async () => {
    try {
      cachedSessions = await getAllSessions();
    } catch {
      cachedSessions = [];
    }
    const todayLocal = toLocalYmd(new Date());
    const res = buildDailySummaryConsultationText(cachedSessions, todayLocal);
    if (res.count === 0) {
      dailyCopyStatus.textContent = "今日の記録がまだありません。";
      dailyCopyStatus.classList.remove("hidden");
      dailyCopyFallback.classList.add("hidden");
      return;
    }
    await copyTextWithFallback(res.text, dailyCopyStatus, dailyCopyFallback);
  });

  // 6.7 最も差が出た場面の画像を保存（ブラウザ内ダウンロードのみ）
  btnSaveKeyframeImg.addEventListener("click", async () => {
    if (!currentResult) return;
    stopPlayback();
    let targetIdx = currentFrameIndex;
    if (
      currentAdvice.kind === "fix" &&
      currentAdvice.turnIndex >= 0 &&
      currentAdvice.turnIndex < currentResult.turns.length
    ) {
      const turn = currentResult.turns[currentAdvice.turnIndex];
      const midT = (turn.startSec + turn.endSec) / 2;
      targetIdx = findNearestFrameIndex(midT);
    }
    await renderResultFrame(targetIdx);
    resultCanvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `form-keyframe-${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }, "image/png");
  });

  async function refreshOfflineStatus(): Promise<void> {
    const status = await checkOfflineReadiness(vitposeDtype);
    if (status.ready) {
      offlineBar.classList.remove("offline-bar-pending");
      offlineBar.classList.add("offline-bar-ok");
      offlineBarText.textContent = `圏外で使えます（${vitposeDtype} モデル・設定・WASMを端末に保存済み）`;
      btnPrecacheModel.classList.add("hidden");
    } else {
      offlineBar.classList.remove("offline-bar-ok");
      offlineBar.classList.add("offline-bar-pending");
      const detail = !status.modelCached
        ? `まだ圏外で使えません（ViTPose ${vitposeDtype} モデルの保存に約50MBの空き容量が必要です）`
        : "まだ圏外で使えません（ページを1回再読み込みすると完了します）";
      offlineBarText.textContent = detail;
      btnPrecacheModel.classList.toggle("hidden", status.modelCached);
    }
  }

  btnPrecacheModel.addEventListener("click", async () => {
    btnPrecacheModel.disabled = true;
    try {
      await detector.init(
        "vitpose",
        (msg) => {
          offlineBarText.textContent = msg;
        },
        vitposeDtype
      );
      await refreshOfflineStatus();
    } catch (err) {
      offlineBarText.textContent = `モデル保存に失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`;
    } finally {
      btnPrecacheModel.disabled = false;
    }
  });

  btnCleanupUnusedModels.addEventListener("click", async () => {
    btnCleanupUnusedModels.disabled = true;
    try {
      const deleted = await deleteUnusedModelCaches(vitposeDtype);
      await refreshOfflineStatus();
      offlineBarText.textContent =
        deleted > 0
          ? `使っていないモデル ${deleted} 件をキャッシュから削除しました。`
          : "削除できる使っていないモデルはありませんでした。";
    } finally {
      btnCleanupUnusedModels.disabled = false;
    }
  });

  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      void refreshOfflineStatus();
    });
  }
  void refreshOfflineStatus();

  showScreen("setup");
}
