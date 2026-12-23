import { describe, expect, it } from "vitest";
import {
  buildDailySummaryConsultationText,
  buildSingleConsultationText,
} from "../src/advice/prompt";
import type { Session } from "../src/types";

function makeSession(id: string, createdAt: string): Session {
  return {
    id,
    schemaVersion: 1,
    createdAt,
    sport: "ski",
    technique: "carving",
    capture: "follow",
    view: "back",
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "fp32",
    videoName: `${id}.mp4`,
    range: { startSec: 0, endSec: 10 },
    fps: 30,
    detectionRate: 0.9123,
    rollRefs: [],
    frames: [
      {
        t: 0,
        footGap: null,
        kneeLeft: null,
        kneeRight: null,
        legLean: 10,
        outerExtend: 1.1234,
        angulation: 18.6,
        shin: 4.2,
      },
    ],
    turns: [],
    summary: {
      "inner-lead": {
        left: { value: null, turns: 0 },
        right: { value: null, turns: 0 },
      },
      "outer-extend": {
        left: { value: 1.1876, turns: 3 },
        right: { value: 1.0912, turns: 3 },
      },
      angulation: {
        left: { value: 21.7, turns: 3 },
        right: { value: 13.2, turns: 3 },
      },
      shin: {
        left: { value: 4.8, turns: 3 },
        right: { value: 9.4, turns: 3 },
      },
    },
    advice: {
      kind: "fix",
      metric: "outer-extend",
      side: "right",
      basis: "leftRight",
      diff: 0.0964,
      score: 1.6066,
      turnIndex: 1,
    },
    agreed: true,
    coachNote: "外足に乗る意識",
  };
}

describe("6.7 AIに詳しく聞くコピー文面", () => {
  it("この滑りを相談：framesを含めず、小数第2位・角度整数で整形される", () => {
    const text = buildSingleConsultationText(
      makeSession("s1", "2026-12-23T01:00:00.000Z")
    );
    expect(text).toContain("「選ばれた課題」について、練習方法を2つ");
    expect(text).not.toContain('"frames"');
    expect(text).toContain('"value": 1.19');
    expect(text).toContain('"value": 22');
    expect(text).toContain('"coachNote": "外足に乗る意識"');
  });

  it("今日のまとめを相談：最大20件に制限され、新しい順で選ばれる", () => {
    const list: Session[] = [];
    for (let i = 1; i <= 25; i++) {
      const hh = String(Math.floor(i / 2)).padStart(2, "0");
      const mm = i % 2 === 0 ? "30" : "00";
      list.push(makeSession(`s${i}`, `2026-12-23T${hh}:${mm}:00+09:00`));
    }
    const { text, count } = buildDailySummaryConsultationText(
      list,
      "2026-12-23"
    );
    expect(count).toBe(20);
    expect(text).toContain("1日分の記録です。最も多く選ばれた課題について");
    expect(text).not.toContain('"frames"');
    // 新しい s25 が含まれ、最も古い s1 は外れる（現地日時で出力される）
    expect(text).toContain("2026-12-23 12:00:00");
    expect(text).not.toContain("2026-12-23 00:00:00");
  });

  it("現地時間（TZ=Asia/Tokyo）：8:30と12:00は両方「今日」に入り、前日23:30は入らない", () => {
    // 現地 2026-12-23 08:30 = UTC 2026-12-22T23:30:00.000Z
    const morning = makeSession("morning", "2026-12-22T23:30:00.000Z");
    // 現地 2026-12-23 12:00 = UTC 2026-12-23T03:00:00.000Z
    const noon = makeSession("noon", "2026-12-23T03:00:00.000Z");
    // 現地 2026-12-22 23:30 = UTC 2026-12-22T14:30:00.000Z
    const prevNight = makeSession("prevNight", "2026-12-22T14:30:00.000Z");

    const { text, count } = buildDailySummaryConsultationText(
      [morning, noon, prevNight],
      "2026-12-23"
    );
    expect(count).toBe(2);
    expect(text).toContain("2026-12-23 08:30:00");
    expect(text).toContain("2026-12-23 12:00:00");
    expect(text).not.toContain("2026-12-22 23:30:00");
  });
});
