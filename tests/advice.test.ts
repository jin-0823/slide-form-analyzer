import { describe, expect, it } from "vitest";
import {
  computeBaseline,
  findPreviousDifferentVideoSession,
  selectAdvice,
} from "../src/advice/rules";
import { buildAdvicePresentation } from "../src/advice/texts";
import { computeAgreementStats } from "../src/storage/db";
import type { MetricSummary, Session } from "../src/types";

const ALL_ENABLED = {
  "inner-lead": true,
  "outer-extend": true,
  angulation: true,
  shin: true,
};

function makeEmptySummary(): MetricSummary {
  return {
    "inner-lead": {
      left: { value: null, turns: 0 },
      right: { value: null, turns: 0 },
    },
    "outer-extend": {
      left: { value: null, turns: 0 },
      right: { value: null, turns: 0 },
    },
    angulation: {
      left: { value: null, turns: 0 },
      right: { value: null, turns: 0 },
    },
    shin: {
      left: { value: null, turns: 0 },
      right: { value: null, turns: 0 },
    },
  };
}

describe("設計書 10章：規則テスト（全6項目）", () => {
  it("①右0.30・左0.12、③④⑤は差なし、基準なし、今の課題は inner-lead → inner-lead、右、差0.18、点2.7", () => {
    const summary = makeEmptySummary();
    summary["inner-lead"] = {
      left: { value: 0.12, turns: 2 },
      right: { value: 0.3, turns: 3 },
    };
    summary["outer-extend"] = {
      left: { value: 1.1, turns: 2 },
      right: { value: 1.1, turns: 2 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.9,
      focusMetric: "inner-lead",
      enabledMetrics: ALL_ENABLED,
    });

    expect(res.kind).toBe("fix");
    if (res.kind === "fix") {
      expect(res.metric).toBe("inner-lead");
      expect(res.side).toBe("right");
      expect(Math.abs(res.diff - 0.18)).toBeLessThanOrEqual(0.01);
      expect(Math.abs(res.score - 2.7)).toBeLessThanOrEqual(0.01);
    }
  });

  it("①の左右差0.06だけ → 差なし（none）", () => {
    const summary = makeEmptySummary();
    summary["inner-lead"] = {
      left: { value: 0.1, turns: 2 },
      right: { value: 0.16, turns: 2 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.9,
      focusMetric: "inner-lead",
      enabledMetrics: ALL_ENABLED,
    });

    expect(res).toEqual({ kind: "none" });
  });

  it("①の左右差0.12、④の左右差12度、今の課題は inner-lead、前回なし → inner-lead（1.8 対 1.5）", () => {
    const summary = makeEmptySummary();
    summary["inner-lead"] = {
      left: { value: 0.1, turns: 2 },
      right: { value: 0.22, turns: 2 },
    };
    summary.angulation = {
      left: { value: 24, turns: 2 },
      right: { value: 12, turns: 2 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.9,
      focusMetric: "inner-lead",
      enabledMetrics: ALL_ENABLED,
    });

    expect(res.kind).toBe("fix");
    if (res.kind === "fix") {
      expect(res.metric).toBe("inner-lead");
      expect(Math.abs(res.score - 1.8)).toBeLessThanOrEqual(0.01);
    }
  });

  it("前回は angulation。④の左右差8度、③の左右差0.08、今の課題は inner-lead（測れない） → angulation を続ける", () => {
    const summary = makeEmptySummary();
    summary.angulation = {
      left: { value: 24, turns: 2 },
      right: { value: 16, turns: 2 },
    };
    summary["outer-extend"] = {
      left: { value: 1.18, turns: 2 },
      right: { value: 1.1, turns: 2 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.9,
      view: "back",
      focusMetric: "inner-lead",
      prevAdviceMetric: "angulation",
      enabledMetrics: ALL_ENABLED,
    });

    expect(res.kind).toBe("fix");
    if (res.kind === "fix") {
      expect(res.metric).toBe("angulation");
      expect(res.side).toBe("right");
    }
  });

  it("検出率60% → 撮り直し（lowDetection）", () => {
    const summary = makeEmptySummary();
    summary["outer-extend"] = {
      left: { value: 1.2, turns: 3 },
      right: { value: 1.0, turns: 3 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.6,
      focusMetric: "inner-lead",
      enabledMetrics: ALL_ENABLED,
    });

    expect(res).toEqual({ kind: "retake", reason: "lowDetection" });
  });

  it("③が左1ターンだけ、基準なし、ほかも測定不可 → 撮り直し（fewTurns）", () => {
    const summary = makeEmptySummary();
    summary["outer-extend"] = {
      left: { value: 1.1, turns: 1 },
      right: { value: null, turns: 0 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.9,
      focusMetric: "inner-lead",
      enabledMetrics: ALL_ENABLED,
    });

    expect(res).toEqual({ kind: "retake", reason: "fewTurns" });
  });

  it("6.5 アドバイス文章に禁止表現が含まれず、レールターン文言も切り替わる", () => {
    const summary = makeEmptySummary();
    summary["inner-lead"] = {
      left: { value: 0.12, turns: 2 },
      right: { value: 0.3, turns: 3 },
    };
    const p = buildAdvicePresentation({
      advice: {
        kind: "fix",
        metric: "inner-lead",
        side: "right",
        basis: "leftRight",
        diff: 0.18,
        score: 2.7,
        turnIndex: 0,
      },
      technique: "rail",
      view: "side",
      summary,
      detectionRate: 0.86,
    });
    expect(p.headline).toBe("右ターンで、内足を引いて押す");
    expect(p.reason).toContain("0.18");
    expect(p.reason).not.toMatch(/原因|上手い|下手|まっすぐ伸ばす/);
    expect(p.disclaimer).toBe(
      "これは体の形から出した候補です。踏む力や原因は測れません。コーチの言葉を優先してください"
    );
  });

  it("6.5 左ターンの outer-extend の見出しに「右足」、右ターンなら「左足」が入る", () => {
    const summary = makeEmptySummary();
    summary["outer-extend"] = {
      left: { value: 1.04, turns: 2 },
      right: { value: 1.12, turns: 2 },
    };

    const leftPres = buildAdvicePresentation({
      advice: {
        kind: "fix",
        metric: "outer-extend",
        side: "left",
        basis: "leftRight",
        diff: 0.08,
        score: 1.33,
        turnIndex: 0,
      },
      technique: "carving",
      view: "back",
      summary,
      detectionRate: 0.92,
    });
    expect(leftPres.headline).toBe("左ターンで、内足を軽くして右足を踏む");
    expect(leftPres.reason).toBe(
      "左ターンは、外足（右足）の伸びが反対より0.08小さいです。"
    );

    const rightPres = buildAdvicePresentation({
      advice: {
        kind: "fix",
        metric: "outer-extend",
        side: "right",
        basis: "leftRight",
        diff: 0.08,
        score: 1.33,
        turnIndex: 1,
      },
      technique: "carving",
      view: "back",
      summary,
      detectionRate: 0.92,
    });
    expect(rightPres.headline).toBe("右ターンで、内足を軽くして左足を踏む");
    expect(rightPres.reason).toBe(
      "右ターンは、外足（左足）の伸びが反対より0.08小さいです。"
    );

    const angPres = buildAdvicePresentation({
      advice: {
        kind: "fix",
        metric: "angulation",
        side: "right",
        basis: "leftRight",
        diff: 10,
        score: 1.25,
        turnIndex: 1,
      },
      technique: "carving",
      view: "back",
      summary,
      detectionRate: 0.92,
    });
    expect(angPres.headline).toBe("右ターンで、頭を内側に入れず肩を水平に");
    expect(angPres.reason).toBe(
      "右ターンは、くの字の角度が反対より10度小さいです。"
    );
    expect(angPres.disclaimer).toBe(
      "これは体の形から出した候補です。踏む力や原因は測れません。コーチの言葉を優先してください"
    );
  });
});

function makeMockSession(overrides: Partial<Session> & { id: string }): Session {
  const summary = makeEmptySummary();
  summary["outer-extend"] = {
    left: { value: 1.15, turns: 2 },
    right: { value: 1.12, turns: 2 },
  };
  return {
    schemaVersion: 1,
    createdAt: "2026-12-23T01:00:00.000Z",
    sport: "ski",
    technique: "carving",
    capture: "follow",
    view: "back",
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "fp32",
    videoName: "run1.mp4",
    videoSize: 10_000_000,
    range: { startSec: 0, endSec: 10 },
    fps: 30,
    detectionRate: 0.9,
    rollRefs: [],
    frames: [],
    turns: [],
    summary,
    advice: {
      kind: "fix",
      metric: "outer-extend",
      side: "right",
      basis: "leftRight",
      diff: 0.08,
      score: 1.33,
      turnIndex: 0,
    },
    agreed: true,
    coachNote: "",
    ...overrides,
  };
}

describe("6.2 同じ動画の記録は1件として数える", () => {
  const cond = {
    sport: "ski" as const,
    technique: "carving" as const,
    capture: "follow" as const,
    view: "back" as const,
    modelId: "onnx-community/vitpose-base-simple",
    dtype: "fp32",
  };

  it("同じ動画の記録が3件だけなら、基準は「なし（null）」になる", () => {
    const sessions = [
      makeMockSession({ id: "s1", createdAt: "2026-12-23T01:00:00Z", videoName: "same.mp4", videoSize: 1000, range: { startSec: 0, endSec: 10 } }),
      makeMockSession({ id: "s2", createdAt: "2026-12-23T02:00:00Z", videoName: "same.mp4", videoSize: 1000, range: { startSec: 1, endSec: 10 } }),
      makeMockSession({ id: "s3", createdAt: "2026-12-23T03:00:00Z", videoName: "same.mp4", videoSize: 1000, range: { startSec: 0, endSec: 9 } }),
    ];

    const baseline = computeBaseline(sessions, cond, undefined, {
      videoName: "other.mp4",
      videoSize: 2000,
      range: { startSec: 0, endSec: 10 },
    });
    expect(baseline).toBeNull();
  });

  it("別の動画の記録が3件あれば、基準ができる（今と同じ動画は除外される）", () => {
    const sessions = [
      makeMockSession({ id: "s1", createdAt: "2026-12-23T01:00:00Z", videoName: "a.mp4", videoSize: 1000 }),
      makeMockSession({ id: "s2", createdAt: "2026-12-23T02:00:00Z", videoName: "b.mp4", videoSize: 2000 }),
      makeMockSession({ id: "s3", createdAt: "2026-12-23T03:00:00Z", videoName: "c.mp4", videoSize: 3000 }),
    ];

    const baseline = computeBaseline(sessions, cond, undefined, {
      videoName: "current.mp4",
      videoSize: 4000,
      range: { startSec: 0, endSec: 10 },
    });
    expect(baseline).not.toBeNull();
    expect(baseline!["outer-extend"]!.left).toBeCloseTo(1.15, 4);
    expect(baseline!["outer-extend"]!.right).toBeCloseTo(1.12, 4);
  });

  it("直前の記録が同じ動画なら、前回の課題には、その前の別の動画の記録を使う", () => {
    const sessions = [
      makeMockSession({
        id: "old-diff",
        createdAt: "2026-12-23T01:00:00Z",
        videoName: "prev_run.mp4",
        videoSize: 5000,
        advice: {
          kind: "fix",
          metric: "angulation",
          side: "left",
          basis: "leftRight",
          diff: 10,
          score: 1.25,
          turnIndex: 0,
        },
      }),
      makeMockSession({
        id: "recent-same",
        createdAt: "2026-12-23T02:00:00Z",
        videoName: "current.mp4",
        videoSize: 9000,
        range: { startSec: 0, endSec: 10 },
        advice: {
          kind: "fix",
          metric: "outer-extend",
          side: "right",
          basis: "leftRight",
          diff: 0.08,
          score: 1.33,
          turnIndex: 0,
        },
      }),
    ];

    const prev = findPreviousDifferentVideoSession(sessions, {
      videoName: "current.mp4",
      videoSize: 9000,
      range: { startSec: 0, endSec: 10 },
    });
    expect(prev?.id).toBe("old-diff");
    expect(prev?.advice.kind === "fix" && prev.advice.metric).toBe("angulation");
  });

  it("6.6 合っているの割合も、同じ動画なら一番新しい回答だけを数える", () => {
    const sessions = [
      makeMockSession({ id: "s1", createdAt: "2026-12-23T01:00:00Z", videoName: "dup.mp4", videoSize: 1000, agreed: false }),
      makeMockSession({ id: "s2", createdAt: "2026-12-23T02:00:00Z", videoName: "dup.mp4", videoSize: 1000, agreed: true }),
    ];
    const stats = computeAgreementStats(sessions);
    expect(stats.totalReviewed).toBe(1);
    expect(stats.stats[0].agreedCount).toBe(1);
    expect(stats.stats[0].rate).toBe(1);
  });

  it("fp32 の記録は、q4f16 の「普段の自分（基準）」の計算に入らない", () => {
    const fp32Sessions = [
      makeMockSession({ id: "f1", dtype: "fp32", videoName: "a.mp4", videoSize: 1000 }),
      makeMockSession({ id: "f2", dtype: "fp32", videoName: "b.mp4", videoSize: 2000 }),
      makeMockSession({ id: "f3", dtype: "fp32", videoName: "c.mp4", videoSize: 3000 }),
    ];

    const baselineForQ4 = computeBaseline(
      fp32Sessions,
      { ...cond, dtype: "q4f16" },
      undefined,
      { videoName: "cur.mp4", videoSize: 4000, range: { startSec: 0, endSec: 10 } }
    );
    expect(baselineForQ4).toBeNull();
  });

  it("mode が異なる記録（fast と careful）は普段の自分（基準）に混ざらず、mode がない古い記録は fast 扱いになる", () => {
    const legacyFastSessions = [
      makeMockSession({ id: "m1", videoName: "a.mp4", videoSize: 1000 }),
      makeMockSession({ id: "m2", videoName: "b.mp4", videoSize: 2000 }),
      makeMockSession({ id: "m3", videoName: "c.mp4", videoSize: 3000 }),
    ];

    // careful の基準には fast（未設定）が入らない
    const carefulBase = computeBaseline(
      legacyFastSessions,
      { ...cond, mode: "careful" },
      undefined,
      { videoName: "cur.mp4", videoSize: 4000, range: { startSec: 0, endSec: 10 } }
    );
    expect(carefulBase).toBeNull();

    // fast の基準には mode 未設定の古い記録が入る
    const fastBase = computeBaseline(
      legacyFastSessions,
      { ...cond, mode: "fast" },
      undefined,
      { videoName: "cur.mp4", videoSize: 4000, range: { startSec: 0, endSec: 10 } }
    );
    expect(fastBase).not.toBeNull();
  });

  it("既定設定で shin の左右差が 10 度あり、ほかに差がなければ shin が選ばれる", () => {
    const summary = makeEmptySummary();
    summary["outer-extend"] = {
      left: { value: 1.12, turns: 2 },
      right: { value: 1.12, turns: 2 },
    };
    summary.angulation = {
      left: { value: 20, turns: 2 },
      right: { value: 20, turns: 2 },
    };
    summary.shin = {
      left: { value: 4, turns: 2 },
      right: { value: 14, turns: 2 },
    };

    const res = selectAdvice({
      summary,
      turns: [],
      detectionRate: 0.95,
      view: "back",
    });

    expect(res.kind).toBe("fix");
    if (res.kind === "fix") {
      expect(res.metric).toBe("shin");
      expect(res.side).toBe("right");
      expect(Math.abs(res.diff - 10)).toBeLessThanOrEqual(0.1);
    }
  });
});
