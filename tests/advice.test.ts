import { describe, expect, it } from "vitest";
import { selectAdvice } from "../src/advice/rules";
import { buildAdvicePresentation } from "../src/advice/texts";
import type { MetricSummary } from "../src/types";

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
  });
});
