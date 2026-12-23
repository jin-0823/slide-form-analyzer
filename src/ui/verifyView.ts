import { fixBriefLeftRightFlips } from "../analysis/flipFix";
import {
  pickEvenlySpacedIndices,
  summarizeModelVerification,
  transformLandmarksToCropCanvas,
  type FrameReviewLabel,
  type ModelSampleResult,
} from "../analysis/verify";
import { drawPaddedCropToCanvas } from "../pose/crop";
import type { PoseDetector } from "../pose/detector";
import type { FpsOption, JointName, PoseFrame, PoseModelVariant } from "../types";
import { seekVideo } from "../video/frames";
import { drawSkeletonOverlay, type DotSizePreset } from "./skeleton";

const JOINT_LABELS: [JointName, string][] = [
  ["leftShoulder", "左肩"],
  ["rightShoulder", "右肩"],
  ["leftHip", "左腰"],
  ["rightHip", "右腰"],
  ["leftKnee", "左膝"],
  ["rightKnee", "右膝"],
  ["leftAnkle", "左足首"],
  ["rightAnkle", "右足首"],
];

interface ModelRunBundle {
  modelName: string;
  dtype: string;
  backend: string;
  elapsedMs: number;
  samples: ModelSampleResult[];
  reviews: (FrameReviewLabel | null)[];
}

function fmtPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "未評価";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtScore(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "測定不可";
  return v.toFixed(2);
}

/**
 * 20コマの骨格確認画面（MediaPipe Full vs ViTPose）をマウントして実行する。
 * コマの画像は画面の canvas に描画するだけで、保存もコミットもしない。
 */
export async function runSkeletonVerificationView(
  container: HTMLElement,
  params: {
    video: HTMLVideoElement;
    rawFrames: PoseFrame[];
    correctedFrames: PoseFrame[];
    analyzedModel: PoseModelVariant;
    fps: FpsOption;
    detector: PoseDetector;
    dotSize?: DotSizePreset;
    onBack: () => void;
  }
): Promise<void> {
  const { video, rawFrames, correctedFrames, analyzedModel, fps, detector, onBack } = params;
  const dotSize: DotSizePreset = params.dotSize ?? "medium";
  const indices = pickEvenlySpacedIndices(rawFrames.length, 20);
  const selectedFrames = indices.map((idx) => ({
    frameIdx: idx,
    frame: rawFrames[idx],
    correctedFrame: correctedFrames[idx] ?? rawFrames[idx],
  }));

  container.innerHTML = `
    <div class="card">
      <div class="verify-header">
        <h2>骨格の正しさを確認（等間隔 ${selectedFrames.length} コマ・モデル比較）</h2>
        <button id="btn-verify-back" type="button">結果画面に戻る</button>
      </div>
      <p id="verify-status" class="info-text">MediaPipe Full と ViTPose を同じ ${selectedFrames.length} コマで比較しています…</p>
      <div class="progress-track">
        <div id="verify-progress-fill" class="progress-fill"></div>
      </div>
      <div class="btn-row" style="margin-top: 8px;">
        <button id="btn-verify-cancel" type="button" class="btn-danger">比較を中止する</button>
      </div>
    </div>

    <div id="verify-summary-card" class="card hidden">
      <h2>モデル別 集計表（基準値 0.5 固定）</h2>
      <div id="verify-summary-table"></div>
    </div>

    <div id="verify-grid" class="verify-grid"></div>
  `;

  const btnBack = container.querySelector<HTMLButtonElement>("#btn-verify-back")!;
  const btnCancel = container.querySelector<HTMLButtonElement>("#btn-verify-cancel")!;
  const statusEl = container.querySelector<HTMLElement>("#verify-status")!;
  const progressFill = container.querySelector<HTMLElement>("#verify-progress-fill")!;
  const summaryCard = container.querySelector<HTMLElement>("#verify-summary-card")!;
  const summaryTableEl = container.querySelector<HTMLElement>("#verify-summary-table")!;
  const gridEl = container.querySelector<HTMLElement>("#verify-grid")!;

  const abortController = new AbortController();
  const signal = abortController.signal;

  btnBack.addEventListener("click", () => {
    abortController.abort();
    onBack();
  });
  btnCancel.addEventListener("click", () => {
    abortController.abort();
  });

  if (selectedFrames.length === 0) {
    statusEl.textContent = "比較できるコマがありません。";
    btnCancel.classList.add("hidden");
    return;
  }

  // 1. まず 20 コマの拡大画像をメモリ上のオフスクリーンキャンバスに取得する（保存しない）
  const cropImages: HTMLCanvasElement[] = [];
  const totalSteps = selectedFrames.length * 3;
  let stepDone = 0;

  const updateProgress = (msg: string) => {
    const pct = Math.min(100, Math.round((stepDone / totalSteps) * 100));
    progressFill.style.width = `${pct}%`;
    statusEl.textContent = msg;
  };

  for (let i = 0; i < selectedFrames.length; i++) {
    if (signal.aborted) return;
    const { frame } = selectedFrames[i];
    try {
      await seekVideo(video, frame.t, signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      throw err;
    }

    const crop = frame.cropRect;
    const maxEdge = 280;
    const scale = maxEdge / Math.max(crop.width, crop.height, 1);
    const cw = Math.max(1, Math.round(crop.width * scale));
    const ch = Math.max(1, Math.round(crop.height * scale));

    const off = document.createElement("canvas");
    off.width = cw;
    off.height = ch;
    const ctx = off.getContext("2d")!;
    drawPaddedCropToCanvas(ctx, video, crop, cw, ch);
    cropImages.push(off);

    stepDone++;
    updateProgress(`拡大画像を準備中… (${i + 1}/${selectedFrames.length})`);
    await new Promise((r) => setTimeout(r, 0));
  }

  // 2. MediaPipe Full で同じ 20 コマを推論
  updateProgress("MediaPipe Full を読み込んでいます…");
  await detector.init("full", (msg) => {
    statusEl.textContent = msg;
  });
  if (signal.aborted) return;

  const mpRawSamples: ModelSampleResult[] = [];
  const mpStart = performance.now();
  for (let i = 0; i < selectedFrames.length; i++) {
    if (signal.aborted) return;
    const { frame, correctedFrame } = selectedFrames[i];
    await seekVideo(video, frame.t, signal);
    const outcome = await detector.detectInCrop(video, frame.cropRect);
    mpRawSamples.push({
      t: frame.t,
      cropRect: frame.cropRect,
      // 既にMediaPipe Fullで全コマ分析済みならその補正後骨格をそのまま使う
      landmarks:
        analyzedModel === "full" ? correctedFrame.landmarks : outcome.landmarks,
      hasAllRequiredJoints: outcome.hasAllRequiredJoints,
      rawScores: outcome.rawScores,
    });
    stepDone++;
    updateProgress(`MediaPipe Full で検出中… (${i + 1}/${selectedFrames.length})`);
    await new Promise((r) => setTimeout(r, 0));
  }
  const mpFixedFrames =
    analyzedModel === "full"
      ? null
      : fixBriefLeftRightFlips(
          mpRawSamples.map((s) => ({
            t: s.t,
            cropRect: s.cropRect,
            landmarks: s.landmarks,
            hasAllRequiredJoints: s.hasAllRequiredJoints,
          })),
          fps
        ).frames;
  const mpSamples: ModelSampleResult[] = mpRawSamples.map((s, i) => ({
    ...s,
    landmarks: mpFixedFrames ? mpFixedFrames[i].landmarks : s.landmarks,
  }));
  const mpBundle: ModelRunBundle = {
    modelName: "MediaPipe Full",
    dtype: detector.dtype,
    backend: detector.delegate,
    elapsedMs: performance.now() - mpStart,
    samples: mpSamples,
    reviews: new Array(selectedFrames.length).fill(null),
  };

  // 3. ViTPose で同じ 20 コマを推論（補正後の骨格を表示）
  updateProgress("ViTPose（Hugging Face）を読み込んでいます…");
  await detector.init("vitpose", (msg) => {
    statusEl.textContent = msg;
  });
  if (signal.aborted) return;

  const vpRawSamples: ModelSampleResult[] = [];
  const vpStart = performance.now();
  for (let i = 0; i < selectedFrames.length; i++) {
    if (signal.aborted) return;
    const { frame, correctedFrame } = selectedFrames[i];
    await seekVideo(video, frame.t, signal);
    const outcome = await detector.detectInCrop(video, frame.cropRect);
    vpRawSamples.push({
      t: frame.t,
      cropRect: frame.cropRect,
      // 既にViTPoseで全コマ分析済みならその補正後骨格をそのまま使う
      landmarks:
        analyzedModel === "vitpose" ? correctedFrame.landmarks : outcome.landmarks,
      hasAllRequiredJoints: outcome.hasAllRequiredJoints,
      rawScores: outcome.rawScores,
    });
    stepDone++;
    updateProgress(`ViTPose で検出中… (${i + 1}/${selectedFrames.length})`);
    await new Promise((r) => setTimeout(r, 0));
  }
  const vpFixedFrames =
    analyzedModel === "vitpose"
      ? null
      : fixBriefLeftRightFlips(
          vpRawSamples.map((s) => ({
            t: s.t,
            cropRect: s.cropRect,
            landmarks: s.landmarks,
            hasAllRequiredJoints: s.hasAllRequiredJoints,
          })),
          fps
        ).frames;
  const vpSamples: ModelSampleResult[] = vpRawSamples.map((s, i) => ({
    ...s,
    landmarks: vpFixedFrames ? vpFixedFrames[i].landmarks : s.landmarks,
  }));
  const vpBundle: ModelRunBundle = {
    modelName: "ViTPose",
    dtype: detector.dtype,
    backend: detector.delegate,
    elapsedMs: performance.now() - vpStart,
    samples: vpSamples,
    reviews: new Array(selectedFrames.length).fill(null),
  };

  btnCancel.classList.add("hidden");
  progressFill.style.width = "100%";
  statusEl.textContent = `完了しました。各コマで「合っている」「ずれている」「左右が逆」を付けると上の表が自動更新されます。`;
  summaryCard.classList.remove("hidden");

  const bundles: Record<"mp" | "vp", ModelRunBundle> = {
    mp: mpBundle,
    vp: vpBundle,
  };

  function renderSummaryTable(): void {
    const mpSum = summarizeModelVerification(mpBundle.samples, mpBundle.reviews, {
      modelName: mpBundle.modelName,
      dtype: mpBundle.dtype,
      backend: mpBundle.backend,
      elapsedMs: mpBundle.elapsedMs,
    });
    const vpSum = summarizeModelVerification(vpBundle.samples, vpBundle.reviews, {
      modelName: vpBundle.modelName,
      dtype: vpBundle.dtype,
      backend: vpBundle.backend,
      elapsedMs: vpBundle.elapsedMs,
    });

    const jointRows = JOINT_LABELS.map(([joint, label]) => {
      return `
        <tr>
          <td>平均スコア（${label}）</td>
          <td class="num">${fmtScore(mpSum.jointScoreMeans[joint])}</td>
          <td class="num">${fmtScore(vpSum.jointScoreMeans[joint])}</td>
        </tr>
      `;
    }).join("");

    summaryTableEl.innerHTML = `
      <table class="metrics-table">
        <thead>
          <tr>
            <th>項目</th>
            <th>MediaPipe Full</th>
            <th>ViTPose</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>合っている</td>
            <td class="num">${fmtPct(mpSum.okRatio)}</td>
            <td class="num">${fmtPct(vpSum.okRatio)}</td>
          </tr>
          <tr>
            <td>ずれている</td>
            <td class="num">${fmtPct(mpSum.shiftedRatio)}</td>
            <td class="num">${fmtPct(vpSum.shiftedRatio)}</td>
          </tr>
          <tr>
            <td>左右が逆</td>
            <td class="num">${fmtPct(mpSum.swappedRatio)}</td>
            <td class="num">${fmtPct(vpSum.swappedRatio)}</td>
          </tr>
          <tr>
            <td>評価済みコマ数</td>
            <td class="num">${mpSum.reviewedCount} / ${mpSum.totalSamples}</td>
            <td class="num">${vpSum.reviewedCount} / ${vpSum.totalSamples}</td>
          </tr>
          <tr>
            <td>検出率（8点すべて &ge; 0.5）</td>
            <td class="num">${(mpSum.detectionRate * 100).toFixed(1)}%</td>
            <td class="num">${(vpSum.detectionRate * 100).toFixed(1)}%</td>
          </tr>
          <tr>
            <td>処理時間（${mpSum.totalSamples}コマ合計）</td>
            <td class="num">${(mpSum.elapsedMs / 1000).toFixed(2)}秒（${Math.round(mpSum.msPerFrame)}ms/コマ）</td>
            <td class="num">${(vpSum.elapsedMs / 1000).toFixed(2)}秒（${Math.round(vpSum.msPerFrame)}ms/コマ）</td>
          </tr>
          <tr>
            <td>dtype</td>
            <td class="num">${mpSum.dtype}</td>
            <td class="num">${vpSum.dtype}</td>
          </tr>
          <tr>
            <td>実行環境（WebGPU / WASM 等）</td>
            <td class="num">${mpSum.backend}</td>
            <td class="num">${vpSum.backend}</td>
          </tr>
          ${jointRows}
        </tbody>
      </table>
    `;
  }

  // 4. 20 コマの左右並置カードを構築
  gridEl.innerHTML = "";
  for (let i = 0; i < selectedFrames.length; i++) {
    const { frameIdx, frame } = selectedFrames[i];
    const card = document.createElement("div");
    card.className = "card verify-frame-card";
    card.innerHTML = `
      <div class="verify-frame-title">
        <strong>#${i + 1} / ${selectedFrames.length}</strong>
        <span>元コマ ${frameIdx + 1} ・ ${frame.t.toFixed(2)}秒</span>
      </div>
      <div class="verify-pair">
        <div class="verify-col" data-model="mp" data-idx="${i}">
          <div class="verify-model-label">
            MediaPipe Full
            <span class="verify-pill">${mpBundle.samples[i].hasAllRequiredJoints ? "8点OK" : "欠け/未検出"}</span>
          </div>
          <canvas class="verify-canvas"></canvas>
          <div class="verify-btn-row">
            <button type="button" data-review="ok">合っている</button>
            <button type="button" data-review="shifted">ずれている</button>
            <button type="button" data-review="swapped">左右が逆</button>
          </div>
        </div>
        <div class="verify-col" data-model="vp" data-idx="${i}">
          <div class="verify-model-label">
            ViTPose
            <span class="verify-pill">${vpBundle.samples[i].hasAllRequiredJoints ? "8点OK" : "欠け/未検出"}</span>
          </div>
          <canvas class="verify-canvas"></canvas>
          <div class="verify-btn-row">
            <button type="button" data-review="ok">合っている</button>
            <button type="button" data-review="shifted">ずれている</button>
            <button type="button" data-review="swapped">左右が逆</button>
          </div>
        </div>
      </div>
    `;

    // それぞれの拡大キャンバスに画像＋骨格を描画
    const cols = card.querySelectorAll<HTMLElement>(".verify-col");
    const drawSide = (colEl: HTMLElement, sample: ModelSampleResult) => {
      const canvas = colEl.querySelector<HTMLCanvasElement>("canvas")!;
      const src = cropImages[i];
      canvas.width = src.width;
      canvas.height = src.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(src, 0, 0);
      const mapped = transformLandmarksToCropCanvas(
        sample.landmarks,
        sample.cropRect,
        src.width,
        src.height
      );
      drawSkeletonOverlay(ctx, mapped, null, {
        showCrop: false,
        showLabels: false,
        dotSize,
        videoWidth: src.width,
        videoHeight: src.height,
      });
    };

    drawSide(cols[0], mpBundle.samples[i]);
    drawSide(cols[1], vpBundle.samples[i]);
    gridEl.appendChild(card);
  }

  // 評価ボタンのクリック処理
  gridEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-review]"
    );
    if (!btn) return;
    const col = btn.closest<HTMLElement>(".verify-col");
    if (!col) return;
    const modelKey = col.dataset.model as "mp" | "vp";
    const idx = parseInt(col.dataset.idx ?? "-1", 10);
    const label = btn.dataset.review as FrameReviewLabel;
    if (idx < 0 || !bundles[modelKey]) return;

    // 同じボタンをもう一度押したら未選択に戻す
    const current = bundles[modelKey].reviews[idx];
    const next = current === label ? null : label;
    bundles[modelKey].reviews[idx] = next;

    const allBtns = col.querySelectorAll<HTMLButtonElement>("button[data-review]");
    for (const b of allBtns) {
      b.classList.toggle("btn-active", b.dataset.review === next);
    }

    renderSummaryTable();
  });

  renderSummaryTable();
}
