import { CONFIG } from "../config";
import { computeNextCropRect, expandInitialRect } from "../pose/crop";
import { PoseDetector } from "../pose/detector";
import type {
  FpsOption,
  JointName,
  PoseFrame,
  PoseModelVariant,
  Rect,
  Stage1Result,
} from "../types";
import { buildFrameTimestamps, seekVideo } from "../video/frames";
import { drawSelectionBox, drawSkeletonOverlay } from "./skeleton";

type ScreenMode = "setup" | "analyzing" | "reselect" | "result";

/**
 * 段階1の画面全体（動画選択・範囲指定・滑走者囲み・分析中・囲み直し・骨格重ね再生）を管理する。
 */
export function mountStage1App(root: HTMLElement): void {
  root.innerHTML = `
    <header class="app-header">
      <h1>滑走フォーム分析</h1>
      <span class="stage-badge">段階1：骨格検出の確認</span>
    </header>

    <main class="container">
      <!-- 1. 設定画面（動画選択・範囲・滑走者を囲む） -->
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
              <p class="canvas-hint">最初のコマで、滑走者を指またはマウスで四角く囲んでください</p>
              <div class="stage-canvas-wrap">
                <canvas id="setup-canvas"></canvas>
              </div>
              <div class="btn-row" style="margin-top: 8px;">
                <button id="btn-clear-box" type="button">囲みをやり直す</button>
              </div>
            </div>
          </div>

          <div class="card">
            <h2>2. 分析の範囲と速さ</h2>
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
              <p class="info-text">スマホで10秒の動画に60秒以上かかる場合は15コマ/秒にしてください。</p>
            </div>

            <div class="field">
              <label>切り抜き倍率（体の縦の長さ × 倍率）</label>
              <div class="btn-row">
                <button id="btn-crop-15" type="button">1.5倍</button>
                <button id="btn-crop-20" type="button" class="btn-active">2.0倍（標準）</button>
                <button id="btn-crop-25" type="button">2.5倍</button>
                <button id="btn-crop-30" type="button">3.0倍</button>
              </div>
            </div>

            <div class="field">
              <label>検出モデル</label>
              <div class="btn-row">
                <button id="btn-model-vitpose" type="button" class="btn-active">ViTPose（HF・高精度）</button>
                <button id="btn-model-full" type="button">MediaPipe full</button>
                <button id="btn-model-heavy" type="button">MediaPipe heavy</button>
              </div>
              <p class="info-text">ViTPose は初回のみ Hugging Face からモデルを取得します（PC ブラウザ向け）。</p>
            </div>

            <button id="btn-start-analysis" type="button" class="btn-primary btn-full" disabled>
              骨格検出を開始する
            </button>
            <p id="start-hint" class="info-text">動画を選び、滑走者を囲むと開始できます。</p>
          </div>
        </div>

        <details class="guide-box">
          <summary>撮影のしかた（参考）</summary>
          <h3>内足の前後を見たいとき（振り撮り・真横）</h3>
          <ul>
            <li>コースの横に立ち、滑走者が真横を通る場所を選ぶ</li>
            <li>左ターン、右ターンの両方が目の前に来る場所で撮る</li>
            <li>カメラは水平に保ち、横に振る</li>
          </ul>
          <h3>姿勢と左右の差を見たいとき（追い撮り・後ろ）</h3>
          <ul>
            <li>真後ろにつき、全身を入れる。左右4ターン以上撮る</li>
            <li>滑りながらの撮影は、空いた斜面で無理のない速さで行う。画面ではなく進む先を見る</li>
          </ul>
          <h3>共通</h3>
          <ul>
            <li>60fpsで撮る（スローモーションは避ける）</li>
            <li>画面の高さの3分の1以上に全身を映す</li>
            <li>上着とパンツの色が違う服、体の線が出る服だと検出しやすい</li>
          </ul>
        </details>
      </section>

      <!-- 2. 分析中画面 -->
      <section id="screen-analyzing" class="hidden">
        <div class="card">
          <h2>骨格を検出しています…</h2>
          <p id="analyze-status" class="info-text">モデルを読み込んでいます…</p>
          <div class="progress-track">
            <div id="analyze-progress-fill" class="progress-fill"></div>
          </div>
          <div class="stage-canvas-wrap" style="margin: 10px 0;">
            <canvas id="analyze-canvas"></canvas>
          </div>
          <button id="btn-cancel-analysis" type="button" class="btn-danger btn-full">
            分析を中止する
          </button>
        </div>
      </section>

      <!-- 3. 10コマ連続未検出時の囲み直し画面（設計書 4.3 (6)） -->
      <section id="screen-reselect" class="hidden">
        <div class="card">
          <h2>滑走者を囲み直してください</h2>
          <p id="reselect-message" class="warn-box">
            10コマ続けて検出できませんでした。この場面で滑走者を四角く囲み直してください。
          </p>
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

      <!-- 4. 結果画面（骨格重ね動画再生・検出率・処理時間） -->
      <section id="screen-result" class="hidden">
        <div class="layout-split">
          <div class="card">
            <h2>骨格を重ねた動画</h2>
            <div class="stage-canvas-wrap">
              <canvas id="result-canvas"></canvas>
            </div>

            <div class="legend-row">
              <span><span class="legend-dot" style="background: var(--right-color);"></span>右半身（本人の右）</span>
              <span><span class="legend-dot" style="background: var(--left-color);"></span>左半身（本人の左）</span>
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
              <input id="chk-show-crop" type="checkbox" checked />
              切り抜き枠（緑の破線）を表示する
            </label>
            <label class="checkbox-row">
              <input id="chk-show-labels" type="checkbox" />
              「右」「左」の文字を表示する
            </label>
          </div>

          <div class="card">
            <h2>検出結果（段階1の確認項目）</h2>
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
            <div id="res-low-warning" class="warn-box hidden"></div>

            <div id="res-diagnostics" class="metric-box" style="margin-top: 10px;">
              <div class="metric-label">検出結果の内訳（原因の切り分け）</div>
              <div id="res-diag-summary" class="info-text" style="margin: 6px 0 4px 0;"></div>
              <div id="res-diag-joints" class="info-text" style="margin: 0; font-size: 0.84rem;"></div>
            </div>

            <div class="btn-row" style="margin-top: 12px;">
              <button id="btn-retry-same" type="button" class="btn-primary">範囲・囲みを変えて再分析</button>
              <button id="btn-new-video" type="button">別の動画を選ぶ</button>
            </div>
          </div>
        </div>
      </section>
    </main>
  `;

  // DOM要素の取得
  const screenSetup = root.querySelector<HTMLElement>("#screen-setup")!;
  const screenAnalyzing = root.querySelector<HTMLElement>("#screen-analyzing")!;
  const screenReselect = root.querySelector<HTMLElement>("#screen-reselect")!;
  const screenResult = root.querySelector<HTMLElement>("#screen-result")!;

  const fileInput = root.querySelector<HTMLInputElement>("#video-file-input")!;
  const videoMeta = root.querySelector<HTMLElement>("#video-meta")!;
  const videoError = root.querySelector<HTMLElement>("#video-error")!;
  const setupCanvasArea = root.querySelector<HTMLElement>("#setup-canvas-area")!;
  const setupCanvas = root.querySelector<HTMLCanvasElement>("#setup-canvas")!;
  const btnClearBox = root.querySelector<HTMLButtonElement>("#btn-clear-box")!;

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
  const btnStartAnalysis = root.querySelector<HTMLButtonElement>("#btn-start-analysis")!;
  const startHint = root.querySelector<HTMLElement>("#start-hint")!;

  const analyzeStatus = root.querySelector<HTMLElement>("#analyze-status")!;
  const analyzeProgressFill = root.querySelector<HTMLElement>("#analyze-progress-fill")!;
  const analyzeCanvas = root.querySelector<HTMLCanvasElement>("#analyze-canvas")!;
  const btnCancelAnalysis = root.querySelector<HTMLButtonElement>("#btn-cancel-analysis")!;

  const reselectMessage = root.querySelector<HTMLElement>("#reselect-message")!;
  const reselectCanvas = root.querySelector<HTMLCanvasElement>("#reselect-canvas")!;
  const btnResumeAnalysis = root.querySelector<HTMLButtonElement>("#btn-resume-analysis")!;
  const btnStopFromReselect = root.querySelector<HTMLButtonElement>("#btn-stop-from-reselect")!;

  const resultCanvas = root.querySelector<HTMLCanvasElement>("#result-canvas")!;
  const resultSeek = root.querySelector<HTMLInputElement>("#result-seek")!;
  const resultFrameInfo = root.querySelector<HTMLElement>("#result-frame-info")!;
  const btnPrevFrame = root.querySelector<HTMLButtonElement>("#btn-prev-frame")!;
  const btnPlayPause = root.querySelector<HTMLButtonElement>("#btn-play-pause")!;
  const btnNextFrame = root.querySelector<HTMLButtonElement>("#btn-next-frame")!;
  const btnSpeed025 = root.querySelector<HTMLButtonElement>("#btn-speed-025")!;
  const btnSpeed050 = root.querySelector<HTMLButtonElement>("#btn-speed-050")!;
  const btnSpeed100 = root.querySelector<HTMLButtonElement>("#btn-speed-100")!;
  const chkShowCrop = root.querySelector<HTMLInputElement>("#chk-show-crop")!;
  const chkShowLabels = root.querySelector<HTMLInputElement>("#chk-show-labels")!;

  const resDetectionRate = root.querySelector<HTMLElement>("#res-detection-rate")!;
  const resDetectionSub = root.querySelector<HTMLElement>("#res-detection-sub")!;
  const resElapsed = root.querySelector<HTMLElement>("#res-elapsed")!;
  const resElapsedSub = root.querySelector<HTMLElement>("#res-elapsed-sub")!;
  const resMeta = root.querySelector<HTMLElement>("#res-meta")!;
  const resLowWarning = root.querySelector<HTMLElement>("#res-low-warning")!;
  const resDiagSummary = root.querySelector<HTMLElement>("#res-diag-summary")!;
  const resDiagJoints = root.querySelector<HTMLElement>("#res-diag-joints")!;
  const btnRetrySame = root.querySelector<HTMLButtonElement>("#btn-retry-same")!;
  const btnNewVideo = root.querySelector<HTMLButtonElement>("#btn-new-video")!;

  // 非表示の作業用 video 要素
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";

  const detector = new PoseDetector();

  // アプリ状態
  let currentObjectUrl: string | null = null;
  let videoName = "";
  let videoDuration = 0;
  let videoWidth = 0;
  let videoHeight = 0;
  let startSec = 0;
  let endSec: number = CONFIG.DEFAULT_RANGE_SEC;
  let fps: FpsOption = CONFIG.DEFAULT_FPS;
  let cropMultiplier: number = CONFIG.CROP_BODY_HEIGHT_MULTIPLIER;
  let modelVariant: PoseModelVariant = "vitpose";
  let initialBox: Rect | null = null;
  let abortController: AbortController | null = null;

  // 囲み直し待ちのコールバック
  let reselectBox: Rect | null = null;
  let reselectResolver: ((box: Rect | null) => void) | null = null;

  // 結果画面の再生状態
  let currentResult: Stage1Result | null = null;
  let currentFrameIndex = 0;
  let isPlaying = false;
  let playbackSpeed = 0.5;
  let playTimerId: number | null = null;
  let isSeekingResult = false;

  function showScreen(mode: ScreenMode): void {
    stopPlayback();
    screenSetup.classList.toggle("hidden", mode !== "setup");
    screenAnalyzing.classList.toggle("hidden", mode !== "analyzing");
    screenReselect.classList.toggle("hidden", mode !== "reselect");
    screenResult.classList.toggle("hidden", mode !== "result");
  }

  function updateStartButton(): void {
    const ready = videoDuration > 0 && initialBox !== null && endSec > startSec;
    btnStartAnalysis.disabled = !ready;
    if (videoDuration <= 0) {
      startHint.textContent = "動画を選ぶと開始位置と囲みを設定できます。";
    } else if (!initialBox) {
      startHint.textContent = "最初のコマで滑走者を四角く囲むと開始できます。";
    } else {
      const dur = (endSec - startSec).toFixed(1);
      startHint.textContent = `選択範囲 ${dur}秒（約${Math.round(
        (endSec - startSec) * fps
      )}コマ）を分析します。`;
    }
  }

  /**
   * キャンバス上のポインタ座標を、元動画のピクセル座標に変換する。
   */
  function clientToCanvasCoords(
    canvas: HTMLCanvasElement,
    clientX: number,
    clientY: number
  ): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(rect.width, 1);
    const scaleY = canvas.height / Math.max(rect.height, 1);
    return {
      x: Math.max(0, Math.min(canvas.width, (clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(canvas.height, (clientY - rect.top) * scaleY)),
    };
  }

  /**
   * 指定キャンバスにドラッグ囲み操作を取り付ける。
   */
  function bindBoxSelector(
    canvas: HTMLCanvasElement,
    onBoxChange: (box: Rect | null) => void,
    redrawBase: () => void
  ): void {
    let dragging = false;
    let startPt: { x: number; y: number } | null = null;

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
      const box: Rect = {
        x: Math.min(startPt.x, cur.x),
        y: Math.min(startPt.y, cur.y),
        width: Math.abs(cur.x - startPt.x),
        height: Math.abs(cur.y - startPt.y),
      };
      renderWithBox(box);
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
    ctx.drawImage(video, 0, 0, videoWidth, videoHeight);
    if (initialBox) {
      drawSelectionBox(ctx, initialBox, videoWidth, videoHeight);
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

  bindBoxSelector(
    setupCanvas,
    (box) => {
      initialBox = box;
      updateStartButton();
    },
    () => {
      const ctx = setupCanvas.getContext("2d")!;
      ctx.drawImage(video, 0, 0, videoWidth, videoHeight);
    }
  );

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
      await seekVideo(video, startSec);
      drawSetupFrame();
      updateStartButton();
    } catch {
      // 設計書 4.1 の指定メッセージ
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

  // 範囲の同期とバリデーション（最長20秒）
  async function syncRange(changed: "start" | "end"): Promise<void> {
    if (videoDuration <= 0) return;

    let s = parseFloat(inputStartSec.value);
    let e = parseFloat(inputEndSec.value);
    if (!Number.isFinite(s)) s = 0;
    if (!Number.isFinite(e)) e = Math.min(videoDuration, s + CONFIG.DEFAULT_RANGE_SEC);

    s = Math.max(0, Math.min(videoDuration - 0.2, s));
    e = Math.max(0.2, Math.min(videoDuration, e));

    if (changed === "start") {
      if (e <= s) {
        e = Math.min(videoDuration, s + CONFIG.DEFAULT_RANGE_SEC);
      }
      if (e - s > CONFIG.MAX_RANGE_SEC) {
        e = Math.min(videoDuration, s + CONFIG.MAX_RANGE_SEC);
      }
    } else {
      if (e <= s) {
        s = Math.max(0, e - CONFIG.DEFAULT_RANGE_SEC);
      }
      if (e - s > CONFIG.MAX_RANGE_SEC) {
        s = Math.max(0, e - CONFIG.MAX_RANGE_SEC);
      }
    }

    startSec = Number(s.toFixed(2));
    endSec = Number(e.toFixed(2));
    inputStartSec.value = startSec.toFixed(1);
    inputEndSec.value = endSec.toFixed(1);
    sliderStartSec.value = startSec.toFixed(1);

    if (changed === "start") {
      initialBox = null;
      await seekVideo(video, startSec);
      drawSetupFrame();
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
    initialBox = null;
    drawSetupFrame();
    updateStartButton();
  });

  // FPS 切り替え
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

  // 切り抜き倍率の切り替え（設計書 9章の検証用）
  function setCropMultiplier(val: number, activeBtn: HTMLButtonElement): void {
    cropMultiplier = val;
    for (const btn of [btnCrop15, btnCrop20, btnCrop25, btnCrop30]) {
      btn.classList.toggle("btn-active", btn === activeBtn);
    }
  }
  btnCrop15.addEventListener("click", () => setCropMultiplier(1.5, btnCrop15));
  btnCrop20.addEventListener("click", () => setCropMultiplier(2.0, btnCrop20));
  btnCrop25.addEventListener("click", () => setCropMultiplier(2.5, btnCrop25));
  btnCrop30.addEventListener("click", () => setCropMultiplier(3.0, btnCrop30));

  // モデル切り替え（ViTPose / MediaPipe full / heavy）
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

  // 囲み直し画面のボタン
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

  /**
   * 10コマ連続未検出時にユーザーへ囲み直しを求める。
   */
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

  // 分析の実行（4.2 & 4.3）
  btnStartAnalysis.addEventListener("click", async () => {
    if (!initialBox || videoDuration <= 0) return;

    showScreen("analyzing");
    analyzeProgressFill.style.width = "0%";
    analyzeStatus.textContent = "骨格検出モデルを読み込んでいます…";

    abortController = new AbortController();
    const signal = abortController.signal;

    try {
      await detector.init(modelVariant, (msg) => {
        analyzeStatus.textContent = msg;
      });
    } catch (err) {
      showScreen("setup");
      videoError.textContent = `モデルの読み込みに失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`;
      videoError.classList.remove("hidden");
      return;
    }

    const timestamps = buildFrameTimestamps(startSec, endSec, fps);
    const frames: PoseFrame[] = [];
    let currentCrop = expandInitialRect(initialBox, videoWidth, videoHeight);
    let consecutiveMisses = 0;
    let detectedCount = 0;
    let cancelled = false;

    analyzeCanvas.width = videoWidth;
    analyzeCanvas.height = videoHeight;
    const analyzeCtx = analyzeCanvas.getContext("2d")!;

    const startTimeMs = performance.now();

    for (let i = 0; i < timestamps.length; i++) {
      if (signal.aborted) {
        cancelled = true;
        break;
      }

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

      let outcome = await detector.detectInCrop(video, currentCrop);

      if (outcome.landmarks === null) {
        consecutiveMisses++;
      } else {
        consecutiveMisses = 0;
      }

      // 4.3 (6) 10コマ続けて検出できなければ止め、その場面で囲み直してもらう
      if (consecutiveMisses >= CONFIG.MAX_CONSECUTIVE_MISSES) {
        const newBox = await askUserToReselect(t);
        if (!newBox) {
          cancelled = true;
          break;
        }
        currentCrop = expandInitialRect(newBox, videoWidth, videoHeight);
        consecutiveMisses = 0;
        // 囲み直した枠で同じコマを再検出
        outcome = await detector.detectInCrop(video, currentCrop);
      }

      if (outcome.hasAllRequiredJoints) {
        detectedCount++;
      }

      frames.push({
        t,
        landmarks: outcome.landmarks,
        cropRect: { ...currentCrop },
        hasAllRequiredJoints: outcome.hasAllRequiredJoints,
        rejectReason: outcome.rejectReason,
      });

      // 次のコマの切り抜き位置を更新（4.3 (4)）
      if (outcome.landmarks) {
        const nextCrop = computeNextCropRect(
          currentCrop,
          outcome.landmarks,
          videoWidth,
          videoHeight,
          cropMultiplier
        );
        if (nextCrop) {
          currentCrop = nextCrop;
        }
      }

      // 進捗と検出中の骨格を描画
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

      // UIの描画・中止ボタンの応答を保つため1フレーム譲る
      await new Promise((r) => setTimeout(r, 0));
    }

    const elapsedMs = performance.now() - startTimeMs;
    abortController = null;

    if (frames.length === 0) {
      showScreen("setup");
      return;
    }

    const detectionRate = detectedCount / frames.length;
    currentResult = {
      videoName,
      videoWidth,
      videoHeight,
      range: { startSec, endSec: frames[frames.length - 1].t },
      fps,
      frames,
      detectionRate,
      elapsedMs,
      cancelled,
      delegate: detector.delegate,
      modelVariant,
      cropMultiplier,
    };

    renderResultScreen(currentResult);
  });

  btnCancelAnalysis.addEventListener("click", () => {
    abortController?.abort();
  });

  // 結果画面の描画と動画再生制御
  async function renderResultFrame(index: number): Promise<void> {
    if (!currentResult || isSeekingResult) return;
    const clamped = Math.max(
      0,
      Math.min(currentResult.frames.length - 1, index)
    );
    currentFrameIndex = clamped;
    resultSeek.value = String(clamped);

    const frame = currentResult.frames[clamped];
    isSeekingResult = true;
    try {
      await seekVideo(video, frame.t);
      resultCanvas.width = currentResult.videoWidth;
      resultCanvas.height = currentResult.videoHeight;
      const ctx = resultCanvas.getContext("2d")!;
      ctx.drawImage(
        video,
        0,
        0,
        currentResult.videoWidth,
        currentResult.videoHeight
      );
      drawSkeletonOverlay(ctx, frame.landmarks, frame.cropRect, {
        showCrop: chkShowCrop.checked,
        showLabels: chkShowLabels.checked,
        videoWidth: currentResult.videoWidth,
        videoHeight: currentResult.videoHeight,
      });

      let statusLabel = "8部位すべて検出";
      if (frame.landmarks === null) {
        statusLabel =
          frame.rejectReason === "hipDrift"
            ? "測定不可（別人を拾った疑い）"
            : "測定不可（未検出）";
      } else if (!frame.hasAllRequiredJoints) {
        statusLabel = "一部欠け（visibility不足）";
      }

      resultFrameInfo.textContent = `コマ ${clamped + 1} / ${
        currentResult.frames.length
      } ・ 時刻 ${frame.t.toFixed(2)}秒 ・ ${statusLabel}`;
    } finally {
      isSeekingResult = false;
    }
  }

  function renderResultScreen(result: Stage1Result): void {
    showScreen("result");

    const detectedFrames = result.frames.filter(
      (f) => f.hasAllRequiredJoints
    ).length;
    const ratePct = (result.detectionRate * 100).toFixed(1);
    const elapsedSec = (result.elapsedMs / 1000).toFixed(1);
    const msPerFrame = Math.round(result.elapsedMs / result.frames.length);

    resDetectionRate.textContent = `${ratePct}%`;
    resDetectionSub.textContent = `${detectedFrames} / ${result.frames.length} コマ（8部位そろい）`;

    resElapsed.textContent = `${elapsedSec}秒`;
    resElapsedSub.textContent = `${msPerFrame}ms / コマ（${result.delegate}）`;

    const rangeDur = (result.range.endSec - result.range.startSec).toFixed(1);
    resMeta.textContent = `${result.videoName} ・ 範囲 ${result.range.startSec.toFixed(
      1
    )}〜${result.range.endSec.toFixed(1)}秒（${rangeDur}秒） ・ ${
      result.fps
    }コマ/秒 ・ モデル ${result.modelVariant} ・ 切り抜き ${result.cropMultiplier}倍${
      result.cancelled ? " ・ 途中で終了" : ""
    }`;

    // 失敗原因の内訳を集計
    const partialFrames = result.frames.filter(
      (f) => f.landmarks !== null && !f.hasAllRequiredJoints
    ).length;
    const notDetectedFrames = result.frames.filter(
      (f) => f.landmarks === null && f.rejectReason === "notDetected"
    ).length;
    const hipDriftFrames = result.frames.filter(
      (f) => f.landmarks === null && f.rejectReason === "hipDrift"
    ).length;

    resDiagSummary.textContent = `全8部位OK: ${detectedFrames} ／ 一部欠け(visibility不足): ${partialFrames} ／ 未検出: ${notDetectedFrames} ／ 別人判定: ${hipDriftFrames}`;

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
    const detectedLandmarksFrames = result.frames.filter(
      (f) => f.landmarks !== null
    );
    if (detectedLandmarksFrames.length > 0) {
      const missText = jointLabels
        .map(([key, label]) => {
          const miss = detectedLandmarksFrames.filter(
            (f) => f.landmarks![key] === null
          ).length;
          return `${label}:${miss}`;
        })
        .join(" / ");
      resDiagJoints.textContent = `部位別の欠けコマ数（検出できた${detectedLandmarksFrames.length}コマ中）: ${missText}`;
    } else {
      resDiagJoints.textContent = "骨格が検出されたコマがありませんでした。";
    }

    if (result.detectionRate < CONFIG.MIN_DETECTION_RATE) {
      resLowWarning.textContent = `検出率が${Math.round(
        CONFIG.MIN_DETECTION_RATE * 100
      )}%未満です。明るく大きく映る動画や、切り抜き範囲の見直しをお試しください。`;
      resLowWarning.classList.remove("hidden");
    } else {
      resLowWarning.classList.add("hidden");
    }

    resultSeek.min = "0";
    resultSeek.max = String(Math.max(0, result.frames.length - 1));
    resultSeek.value = "0";
    currentFrameIndex = 0;

    void renderResultFrame(0);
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
    const intervalMs = Math.max(16, Math.round(1000 / (currentResult.fps * playbackSpeed)));
    playTimerId = window.setTimeout(async () => {
      if (!isPlaying || !currentResult) return;
      const next =
        currentFrameIndex + 1 < currentResult.frames.length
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

  btnRetrySame.addEventListener("click", async () => {
    showScreen("setup");
    await seekVideo(video, startSec);
    drawSetupFrame();
    updateStartButton();
  });

  btnNewVideo.addEventListener("click", () => {
    showScreen("setup");
    fileInput.value = "";
    fileInput.click();
  });

  showScreen("setup");
}
