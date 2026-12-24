import { describe, expect, it } from "vitest";
import { buildSingleConsultationText } from "../src/advice/prompt";
import {
  buildSessionFromResult,
  exportSessionsToJson,
  mergeImportedSessions,
  parseImportedSessions,
} from "../src/storage/db";
import {
  buildSessionDetailViewModel,
  updateSessionFeedback,
} from "../src/ui/sessionDetail";
import type { Session, Stage2Result } from "../src/types";

function makeSession(id: string): Session {
  return {
    id,
    schemaVersion: 1,
    createdAt: "2026-12-23T01:00:00.000Z",
    sport: "ski",
    technique: "carving",
    capture: "follow",
    view: "back",
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "fp32",
    videoName: `${id}.mp4`,
    range: { startSec: 0, endSec: 10 },
    fps: 30,
    detectionRate: 0.9,
    rollRefs: [],
    frames: [],
    turns: [],
    summary: {
      "inner-lead": { left: { value: null, turns: 0 }, right: { value: null, turns: 0 } },
      "outer-extend": { left: { value: 1.12, turns: 2 }, right: { value: 1.05, turns: 2 } },
      angulation: { left: { value: 20, turns: 2 }, right: { value: 18, turns: 2 } },
      shin: { left: { value: 5, turns: 2 }, right: { value: 6, turns: 2 } },
    },
    advice: { kind: "none" },
    agreed: null,
    coachNote: "",
  };
}

describe("8章 全記録のJSON書き出し・読み込み（既存を残し重複id除外）", () => {
  it("書き出したJSONを正しく読み戻せる", () => {
    const json = exportSessionsToJson([makeSession("a"), makeSession("b")]);
    const parsed = parseImportedSessions(json);
    expect(parsed.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("読み込みで既存記録を消さず、同じidは重複させない", () => {
    const existing = [makeSession("id-1"), makeSession("id-2")];
    const incoming = [
      makeSession("id-2"), // 既存と重複 → スキップ
      makeSession("id-3"), // 新規 → 追加
      makeSession("id-3"), // 入力内で重複 → スキップ
    ];
    const { toAdd, skipped } = mergeImportedSessions(existing, incoming);
    expect(toAdd.map((s) => s.id)).toEqual(["id-3"]);
    expect(skipped).toBe(2);
  });

  it("保存される記録の dtype が、実際に使った dtype と一致する", () => {
    const emptySide = { left: { value: null, turns: 0 }, right: { value: null, turns: 0 } };
    const result: Stage2Result = {
      sessionId: "sess-q4",
      videoName: "run.mp4",
      videoSize: 12345,
      videoWidth: 1920,
      videoHeight: 1080,
      settings: { sport: "ski", technique: "carving", capture: "follow", view: "back" },
      range: { startSec: 0, endSec: 10 },
      fps: 30,
      rawFrames: [],
      flipFixedFrames: [],
      flipFixSummary: { fixedIntervalCount: 0, fixedFrameCount: 0, suspectIntervals: [] },
      smoothedFrames: [],
      rollRefs: [],
      slopeDeg: null,
      frameMetrics: [],
      turns: [],
      summary: {
        "inner-lead": emptySide,
        "outer-extend": emptySide,
        angulation: emptySide,
        shin: emptySide,
      },
      turnDurationSummary: emptySide,
      kneeSummary: emptySide,
      displayOnlySummary: {
        footVsHip: emptySide,
        kneeDiff: emptySide,
        foreAft: emptySide,
        rhythmCV: null,
        shoulderTilt: {
          ...emptySide,
          avg: null,
        },
      },
      detectionRate: 0.95,
      elapsedMs: 1000,
      cancelled: false,
      delegate: "WebGPU",
      modelVariant: "vitpose",
      dtype: "q4f16",
      cropMultiplier: 1.8,
      retryCount: 0,
    };

    const sessionQ4 = buildSessionFromResult({
      result,
      createdAt: "2026-12-24T00:00:00.000Z",
      advice: { kind: "none" },
      agreed: null,
      coachNote: "",
    });
    expect(sessionQ4.dtype).toBe("q4f16");

    const sessionFp32 = buildSessionFromResult({
      result: { ...result, sessionId: "sess-fp32", dtype: "fp32" },
      createdAt: "2026-12-24T00:00:00.000Z",
      advice: { kind: "none" },
      agreed: null,
      coachNote: "",
    });
    expect(sessionFp32.dtype).toBe("fp32");
  });

  it("keyframeImage や肩の傾きがない古い記録も詳細画面用に安全に開ける", () => {
    const oldSession: Session = {
      ...makeSession("legacy-1"),
      turns: [
        {
          side: "left",
          startSec: 1.0,
          endSec: 2.0,
          source: "auto",
          measurable: true,
          values: { "outer-extend": 1.1, angulation: 18, shin: 5 },
        },
      ],
    };

    const vm = buildSessionDetailViewModel(oldSession);
    expect(vm.hasKeyframeImage).toBe(false);
    expect(vm.hasShoulderTiltData).toBe(false);
    expect(vm.advicePres.headline).toBeTruthy();
  });

  it("メモを変えても、数値・アドバイス・作成日時は変わらず、改行が保持され2000字上限になる", () => {
    const base: Session = {
      ...makeSession("note-1"),
      createdAt: "2026-12-24T01:23:45.000Z",
      advice: {
        kind: "fix",
        metric: "outer-extend",
        side: "left",
        basis: "leftRight",
        diff: 0.08,
        score: 1.33,
        turnIndex: 0,
      },
      summary: {
        "inner-lead": { left: { value: null, turns: 0 }, right: { value: null, turns: 0 } },
        "outer-extend": { left: { value: 1.04, turns: 2 }, right: { value: 1.12, turns: 2 } },
        angulation: { left: { value: 20, turns: 2 }, right: { value: 22, turns: 2 } },
        shin: { left: { value: 4, turns: 2 }, right: { value: 5, turns: 2 } },
      },
      keyframeImage: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    };

    const multiline =
      "1行目：左ターンは右足を踏む\n2行目：右ターンは肩を水平に\n" +
      "あ".repeat(2500);
    const updated = updateSessionFeedback(base, {
      agreed: true,
      coachNote: multiline,
    });

    expect(updated.agreed).toBe(true);
    expect(updated.coachNote.includes("\n")).toBe(true);
    expect(updated.coachNote.length).toBe(2000);
    // 数値・アドバイス・作成日時・画像は変わらない
    expect(updated.summary).toEqual(base.summary);
    expect(updated.advice).toEqual(base.advice);
    expect(updated.createdAt).toBe(base.createdAt);
    expect(updated.keyframeImage).toBe(base.keyframeImage);

    // JSON書き出しには keyframeImage を含め、AI相談コピーには含めない
    const exportedJson = exportSessionsToJson([updated]);
    expect(exportedJson).toContain("data:image/jpeg;base64,");
    const aiText = buildSingleConsultationText(updated, null);
    expect(aiText).not.toContain("data:image/jpeg;base64,");
    expect(aiText).not.toContain("keyframeImage");
  });
});
