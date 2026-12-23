import { describe, expect, it } from "vitest";
import {
  buildVarianceRows,
  evaluateSmallSubjectRatio,
  evaluateViewMismatch,
} from "../src/analysis/quality";
import type { MetricSummary, PoseFrame } from "../src/types";

function makeShoulderFrame(
  t: number,
  leftShoulderX: number,
  rightShoulderX: number,
  bodyHeight = 400
): PoseFrame {
  return {
    t,
    cropRect: { x: 0, y: 0, width: 500, height: 500 },
    hasAllRequiredJoints: true,
    landmarks: {
      leftShoulder: { x: leftShoulderX, y: 100, visibility: 0.9 },
      rightShoulder: { x: rightShoulderX, y: 100, visibility: 0.9 },
      leftHip: { x: leftShoulderX, y: 100 + bodyHeight * 0.45, visibility: 0.9 },
      rightHip: { x: rightShoulderX, y: 100 + bodyHeight * 0.45, visibility: 0.9 },
      leftKnee: { x: leftShoulderX, y: 100 + bodyHeight * 0.72, visibility: 0.9 },
      rightKnee: { x: rightShoulderX, y: 100 + bodyHeight * 0.72, visibility: 0.9 },
      leftAnkle: { x: leftShoulderX, y: 100 + bodyHeight, visibility: 0.9 },
      rightAnkle: { x: rightShoulderX, y: 100 + bodyHeight, visibility: 0.9 },
    },
  };
}

function makeSummary(
  outerL: number | null,
  outerR: number | null,
  angL: number | null,
  angR: number | null,
  shinL: number | null,
  shinR: number | null
): MetricSummary {
  return {
    "inner-lead": {
      left: { value: null, turns: 0 },
      right: { value: null, turns: 0 },
    },
    "outer-extend": {
      left: { value: outerL, turns: outerL !== null ? 2 : 0 },
      right: { value: outerR, turns: outerR !== null ? 2 : 0 },
    },
    angulation: {
      left: { value: angL, turns: angL !== null ? 2 : 0 },
      right: { value: angR, turns: angR !== null ? 2 : 0 },
    },
    shin: {
      left: { value: shinL, turns: shinL !== null ? 2 : 0 },
      right: { value: shinR, turns: shinR !== null ? 2 : 0 },
    },
  };
}

describe("向きの確認（正面・後ろの肩左右チェック）", () => {
  it("正面で左肩が画面右(xが大きい)なら問題なし、30%超逆なら警告", () => {
    const okFrames = [
      makeShoulderFrame(0, 300, 200),
      makeShoulderFrame(0.1, 310, 210),
      makeShoulderFrame(0.2, 290, 220),
    ];
    const ok = evaluateViewMismatch(okFrames, "front");
    expect(ok.ratio).toBe(0);
    expect(ok.shouldWarn).toBe(false);

    // 10コマ中4コマ(40%)が逆向き
    const badFrames = [
      ...Array.from({ length: 6 }, (_, i) => makeShoulderFrame(i * 0.1, 300, 200)),
      ...Array.from({ length: 4 }, (_, i) => makeShoulderFrame(0.6 + i * 0.1, 200, 300)),
    ];
    const warn = evaluateViewMismatch(badFrames, "front");
    expect(warn.ratio).toBeCloseTo(0.4, 5);
    expect(warn.shouldWarn).toBe(true);
  });

  it("後ろで左肩が画面左(xが小さい)なら問題なし、ちょうど30%は警告しない", () => {
    const borderFrames = [
      ...Array.from({ length: 7 }, (_, i) => makeShoulderFrame(i * 0.1, 200, 300)),
      ...Array.from({ length: 3 }, (_, i) => makeShoulderFrame(0.7 + i * 0.1, 300, 200)),
    ];
    const res = evaluateViewMismatch(borderFrames, "back");
    expect(res.ratio).toBeCloseTo(0.3, 5);
    expect(res.shouldWarn).toBe(false);
  });

  it("真横では向き判定の対象外（null）になる", () => {
    const res = evaluateViewMismatch([makeShoulderFrame(0, 200, 300)], "side");
    expect(res.ratio).toBeNull();
    expect(res.shouldWarn).toBe(false);
  });
});

describe("大きさの確認（画面高さの1/3未満の割合）", () => {
  it("画面高さ900pxに対して、高さ300px未満のコマの割合を計算する", () => {
    const frames = [
      makeShoulderFrame(0, 200, 300, 400), // >= 300
      makeShoulderFrame(0.1, 200, 300, 250), // < 300
      makeShoulderFrame(0.2, 200, 300, 299), // < 300
      makeShoulderFrame(0.3, 200, 300, 300), // >= 300
    ];
    const res = evaluateSmallSubjectRatio(frames, 900);
    expect(res.evaluatedCount).toBe(4);
    expect(res.smallCount).toBe(2);
    expect(res.ratio).toBeCloseTo(0.5, 5);
  });
});

describe("ぶれの確認（3回比較と意味のある差の半分判定）", () => {
  it("最大−最小が意味のある差の半分を超えた行に exceedsHalf=true を付ける", () => {
    const runs: MetricSummary[] = [
      makeSummary(1.1, 1.2, 18, 20, 5, 10),
      makeSummary(1.12, 1.26, 20, 20, 7, 15),
      makeSummary(1.11, 1.21, 22, 21, 6, 11),
    ];
    const rows = buildVarianceRows(runs, "back");

    // outer-extend (半分=0.04): left spread=0.02(OK), right spread=0.06(超)
    const outerL = rows.find((r) => r.metric === "outer-extend" && r.side === "left")!;
    const outerR = rows.find((r) => r.metric === "outer-extend" && r.side === "right")!;
    expect(outerL.spread).toBeCloseTo(0.02, 5);
    expect(outerL.exceedsHalf).toBe(false);
    expect(outerR.spread).toBeCloseTo(0.06, 5);
    expect(outerR.exceedsHalf).toBe(true);

    // angulation (半分=3度): left spread=4(超), right spread=1(OK)
    const angL = rows.find((r) => r.metric === "angulation" && r.side === "left")!;
    const angR = rows.find((r) => r.metric === "angulation" && r.side === "right")!;
    expect(angL.spread).toBeCloseTo(4, 5);
    expect(angL.exceedsHalf).toBe(true);
    expect(angR.spread).toBeCloseTo(1, 5);
    expect(angR.exceedsHalf).toBe(false);

    // shin (半分=4度): left spread=2(OK), right spread=5(超)
    const shinL = rows.find((r) => r.metric === "shin" && r.side === "left")!;
    const shinR = rows.find((r) => r.metric === "shin" && r.side === "right")!;
    expect(shinL.spread).toBeCloseTo(2, 5);
    expect(shinL.exceedsHalf).toBe(false);
    expect(shinR.spread).toBeCloseTo(5, 5);
    expect(shinR.exceedsHalf).toBe(true);
  });
});
