import { describe, expect, it } from "vitest";
import {
  buildSessionFromResult,
  exportSessionsToJson,
  mergeImportedSessions,
  parseImportedSessions,
} from "../src/storage/db";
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
});
