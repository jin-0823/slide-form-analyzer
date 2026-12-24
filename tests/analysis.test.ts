import { describe, expect, it } from "vitest";
import {
  calcAngulationDeg,
  calcFootGap,
  calcFootVsHipOffset,
  calcForeAftPosition,
  calcFrontBackMetricsForSide,
  calcInnerLead,
  calcKneeAngleDeg,
  calcKneeDiffDeg,
  calcLegLeanDeg,
  calcOuterExtend,
  calcRhythmCV,
  calcShinAngleDiffDeg,
  calcShoulderTiltDeg,
  tiltDeg,
} from "../src/analysis/metrics";
import {
  interpolateShortGaps,
  smoothNumberSeries,
  swapLeftRightInRange,
} from "../src/analysis/smooth";
import { populateTurnValues, summarizeTurns } from "../src/analysis/summary";
import { detectTurns } from "../src/analysis/turns";
import type {
  BodyLandmarks,
  FrameMetrics,
  LandmarkPoint,
  Point2D,
  PoseFrame,
} from "../src/types";

function rotatePoint(pt: LandmarkPoint, center: Point2D, deg: number): LandmarkPoint {
  const rad = (deg * Math.PI) / 180;
  const dx = pt.x - center.x;
  const dy = pt.y - center.y;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: center.x + dx * cos - dy * sin,
    y: center.y + dx * sin + dy * cos,
    visibility: pt.visibility,
  };
}

function rotateBody(body: BodyLandmarks, center: Point2D, deg: number): BodyLandmarks {
  return {
    leftShoulder: body.leftShoulder ? rotatePoint(body.leftShoulder, center, deg) : null,
    rightShoulder: body.rightShoulder ? rotatePoint(body.rightShoulder, center, deg) : null,
    leftHip: body.leftHip ? rotatePoint(body.leftHip, center, deg) : null,
    rightHip: body.rightHip ? rotatePoint(body.rightHip, center, deg) : null,
    leftKnee: body.leftKnee ? rotatePoint(body.leftKnee, center, deg) : null,
    rightKnee: body.rightKnee ? rotatePoint(body.rightKnee, center, deg) : null,
    leftAnkle: body.leftAnkle ? rotatePoint(body.leftAnkle, center, deg) : null,
    rightAnkle: body.rightAnkle ? rotatePoint(body.rightAnkle, center, deg) : null,
  };
}

describe("設計書 10章：計算テスト（全15項目）", () => {
  it("足の前後差：右へ進む (+0.20) / 左へ進む (-0.20)", () => {
    const toRight = calcFootGap(120, 100, 100, "toRight")!;
    expect(Math.abs(toRight - 0.2)).toBeLessThanOrEqual(0.01);

    const toLeft = calcFootGap(120, 100, 100, "toLeft")!;
    expect(Math.abs(toLeft - -0.2)).toBeLessThanOrEqual(0.01);
  });

  it("内足の出方：足の前後差 +0.20、左ターン → -0.20", () => {
    const inner = calcInnerLead(0.2, "left");
    expect(Math.abs(inner - -0.2)).toBeLessThanOrEqual(0.01);
  });

  it("膝の角度：腰(0,0)、膝(0,100)、足首(100,100) → 90度", () => {
    const deg = calcKneeAngleDeg(
      { x: 0, y: 0 },
      { x: 0, y: 100 },
      { x: 100, y: 100 }
    )!;
    expect(Math.abs(deg - 90)).toBeLessThanOrEqual(0.1);
  });

  it("tilt：下(100,200)、上(150,113.4) → +30度", () => {
    const deg = tiltDeg({ x: 100, y: 200 }, { x: 150, y: 113.4 });
    expect(Math.abs(deg - 30)).toBeLessThanOrEqual(0.1);
  });

  it("脚の傾き：tilt +30、ρ=+5、後ろから → +25度 / ρ=0、正面から → -30度", () => {
    const back = calcLegLeanDeg(30, 5, "back");
    expect(Math.abs(back - 25)).toBeLessThanOrEqual(0.1);

    const front = calcLegLeanDeg(30, 0, "front");
    expect(Math.abs(front - -30)).toBeLessThanOrEqual(0.1);
  });

  it("外足の伸び：外足の距離100、内足の距離80 → 1.25", () => {
    const ratio = calcOuterExtend(100, 80)!;
    expect(Math.abs(ratio - 1.25)).toBeLessThanOrEqual(0.01);
  });

  it("くの字の角度：脚+30・上体+10 → +20度 / 脚-30・上体-10 → +20度", () => {
    const pos = calcAngulationDeg(30, 10)!;
    expect(Math.abs(pos - 20)).toBeLessThanOrEqual(0.1);

    const neg = calcAngulationDeg(-30, -10)!;
    expect(Math.abs(neg - 20)).toBeLessThanOrEqual(0.1);
  });

  it("すねの角度差：右ターン(+30,+20) → +10度 / 左ターン(-20,-30) → +10度", () => {
    const rightTurn = calcShinAngleDiffDeg("right", 30, 20);
    expect(Math.abs(rightTurn - 10)).toBeLessThanOrEqual(0.1);

    const leftTurn = calcShinAngleDiffDeg("left", -20, -30);
    expect(Math.abs(leftTurn - 10)).toBeLessThanOrEqual(0.1);
  });

  it("5.12 ⑧ 腰に対する足のずれ：内足の出方+0.25、内腰の出方+0.10 → +0.15", () => {
    const val = calcFootVsHipOffset(0.25, 0.1);
    expect(Math.abs(val - 0.15)).toBeLessThanOrEqual(0.01);
  });

  it("5.12 ⑨ 左右の膝の差：外足145度、内足117度 → 28度", () => {
    const val = calcKneeDiffDeg(145, 117);
    expect(Math.abs(val - 28)).toBeLessThanOrEqual(0.1);
  });

  it("5.12 ⑩ 前後の位置：θ=0 で +0.10、θ=20 で 0.00", () => {
    const v0 = calcForeAftPosition(
      { x: 110, y: 100 },
      { x: 100, y: 200 },
      100,
      "toRight",
      0
    )!;
    expect(Math.abs(v0 - 0.1)).toBeLessThanOrEqual(0.01);

    const v20 = calcForeAftPosition(
      { x: 134.2, y: 106.0 },
      { x: 100, y: 200 },
      100,
      "toRight",
      20
    )!;
    expect(Math.abs(v20 - 0.0)).toBeLessThanOrEqual(0.01);
  });

  it("5.12 ⑪ リズム：1.0、1.2、1.0、1.2秒 → 0.09（4ターン未満は null）", () => {
    const cv = calcRhythmCV([1.0, 1.2, 1.0, 1.2])!;
    expect(Math.abs(cv - 0.09)).toBeLessThanOrEqual(0.01);
    expect(calcRhythmCV([1.0, 1.2, 1.0])).toBeNull();
  });

  it("カメラの傾き：全部の点を同じ中心で7度回しても③④⑤が変わらない", () => {
    // 後ろから見た右ターン姿勢（脚は右へ大きく傾き、上体はやや起きている）
    const body: BodyLandmarks = {
      leftShoulder: { x: 245, y: 120, visibility: 0.95 },
      rightShoulder: { x: 285, y: 125, visibility: 0.95 },
      leftHip: { x: 240, y: 220, visibility: 0.95 },
      rightHip: { x: 270, y: 225, visibility: 0.95 },
      leftKnee: { x: 215, y: 310, visibility: 0.95 },
      rightKnee: { x: 255, y: 300, visibility: 0.95 },
      leftAnkle: { x: 185, y: 400, visibility: 0.95 },
      rightAnkle: { x: 235, y: 380, visibility: 0.95 },
    };

    const rotated = rotateBody(body, { x: 250, y: 250 }, 7);

    const orig = calcFrontBackMetricsForSide(body, "back", "right");
    const rot = calcFrontBackMetricsForSide(rotated, "back", "right");

    expect(orig.outerExtend).not.toBeNull();
    expect(orig.angulation).not.toBeNull();
    expect(orig.shin).not.toBeNull();

    expect(Math.abs(orig.outerExtend! - rot.outerExtend!)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(orig.angulation! - rot.angulation!)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(orig.shin! - rot.shin!)).toBeLessThanOrEqual(0.1);
  });

  it("ターン検出：傾き=20×cos(πt)、0〜6秒、30コマ/秒 → 左右左右左の5ターン、各1.0秒、最大20度", () => {
    const fps = 30;
    const frames: FrameMetrics[] = [];
    for (let i = 0; i <= 6 * fps; i++) {
      const t = i / fps;
      frames.push({
        t,
        footGap: null,
        kneeLeft: null,
        kneeRight: null,
        legLean: 20 * Math.cos(Math.PI * t),
        outerExtend: null,
        angulation: null,
        shin: null,
      });
    }

    const turns = detectTurns(frames);
    expect(turns).toHaveLength(5);
    expect(turns.map((t) => t.side)).toEqual([
      "left",
      "right",
      "left",
      "right",
      "left",
    ]);

    for (const turn of turns) {
      expect(turn.measurable).toBe(true);
      expect(Math.abs((turn.durationSec ?? 0) - 1.0)).toBeLessThanOrEqual(0.04);
      expect(Math.abs((turn.peakLeanDeg ?? 0) - 20)).toBeLessThanOrEqual(0.1);
    }
  });

  it("欠けた値：30コマ/秒で3コマの欠けは補い、4コマの欠けは null のまま", () => {
    // 3コマ欠け（インデックス 1,2,3）
    const gap3 = interpolateShortGaps([0, null, null, null, 4], 30);
    expect(gap3[1]).toBeCloseTo(1, 5);
    expect(gap3[2]).toBeCloseTo(2, 5);
    expect(gap3[3]).toBeCloseTo(3, 5);

    // 4コマ欠け（インデックス 1,2,3,4）
    const gap4 = interpolateShortGaps([0, null, null, null, null, 5], 30);
    expect(gap4[1]).toBeNull();
    expect(gap4[2]).toBeNull();
    expect(gap4[3]).toBeNull();
    expect(gap4[4]).toBeNull();
  });
});

describe("データの整理・ターン集計・左右入替の補助テスト", () => {
  it("平滑化は null をまたいで計算しない（4.5 (3)）", () => {
    const s = smoothNumberSeries(
      [10, 10, 10, null, null, null, null, 100, 100, 100],
      30
    );
    expect(s[2]).toBeCloseTo(10, 5);
    expect(s[3]).toBeNull();
    expect(s[6]).toBeNull();
    expect(s[7]).toBeCloseTo(100, 5);
  });

  it("左右入れ替えは指定範囲のフレームのみ左右を交換する（5.3）", () => {
    const mkFrame = (t: number): PoseFrame => ({
      t,
      cropRect: { x: 0, y: 0, width: 100, height: 100 },
      hasAllRequiredJoints: true,
      landmarks: {
        leftShoulder: { x: 10, y: 10, visibility: 0.9 },
        rightShoulder: { x: 20, y: 10, visibility: 0.9 },
        leftHip: { x: 10, y: 50, visibility: 0.9 },
        rightHip: { x: 20, y: 50, visibility: 0.9 },
        leftKnee: { x: 10, y: 80, visibility: 0.9 },
        rightKnee: { x: 20, y: 80, visibility: 0.9 },
        leftAnkle: { x: 10, y: 100, visibility: 0.9 },
        rightAnkle: { x: 20, y: 100, visibility: 0.9 },
      },
    });
    const frames = [mkFrame(0), mkFrame(1), mkFrame(2)];
    const swapped = swapLeftRightInRange(frames, 0.5, 1.5);
    expect(swapped[0].landmarks!.leftAnkle!.x).toBe(10);
    expect(swapped[1].landmarks!.leftAnkle!.x).toBe(20);
    expect(swapped[1].landmarks!.rightAnkle!.x).toBe(10);
    expect(swapped[2].landmarks!.leftAnkle!.x).toBe(10);
  });

  it("5.10 真横ターンの集計は有効5コマ以上で中央値を算出し、左右別にまとめる", () => {
    const fms: FrameMetrics[] = [];
    for (let i = 0; i < 10; i++) {
      fms.push({
        t: i * 0.1,
        footGap: 0.2,
        kneeLeft: 140,
        kneeRight: 130,
        legLean: null,
        outerExtend: null,
        angulation: null,
        shin: null,
        isSideAligned: true,
      });
    }
    const turns = populateTurnValues(
      [
        {
          side: "right",
          startSec: 0,
          endSec: 0.9,
          source: "manual",
          measurable: true,
          values: {},
        },
        {
          side: "left",
          startSec: 0,
          endSec: 0.9,
          source: "manual",
          measurable: true,
          values: {},
        },
      ],
      [],
      fms,
      {
        sport: "ski",
        technique: "carving",
        capture: "pan",
        view: "side",
        direction: "toRight",
      }
    );

    const summary = summarizeTurns(turns);
    expect(summary["inner-lead"].right.value).toBeCloseTo(0.2, 4);
    expect(summary["inner-lead"].right.turns).toBe(1);
    expect(summary["inner-lead"].left.value).toBeCloseTo(-0.2, 4);
    expect(summary["inner-lead"].left.turns).toBe(1);
  });

  it("5.12 ⑫ 左ターンで左肩が10度下がっていれば +10度、右ターンで左肩が10度下がっていれば -10度", () => {
    const dx = 100;
    const dy = dx * Math.tan((10 * Math.PI) / 180);
    const lm: BodyLandmarks = {
      leftShoulder: { x: 200, y: 100 + dy, visibility: 0.99 },
      rightShoulder: { x: 200 + dx, y: 100, visibility: 0.99 },
      leftHip: { x: 220, y: 260, visibility: 0.99 },
      rightHip: { x: 280, y: 260, visibility: 0.99 },
      leftKnee: null,
      rightKnee: null,
      leftAnkle: null,
      rightAnkle: null,
    };

    const leftTurnTilt = calcShoulderTiltDeg(lm, "left");
    const rightTurnTilt = calcShoulderTiltDeg(lm, "right");
    expect(leftTurnTilt).not.toBeNull();
    expect(rightTurnTilt).not.toBeNull();
    expect(leftTurnTilt!).toBeCloseTo(10, 4);
    expect(rightTurnTilt!).toBeCloseTo(-10, 4);

    // 肩幅が胴の長さの0.25倍未満なら null
    const narrowLm: BodyLandmarks = {
      ...lm,
      leftShoulder: { x: 245, y: 100, visibility: 0.99 },
      rightShoulder: { x: 255, y: 100, visibility: 0.99 },
    };
    expect(calcShoulderTiltDeg(narrowLm, "left")).toBeNull();
  });

  it("5.12 ⑫ 画面全体を5度傾けても、左右の平均はほぼ変わらない", () => {
    const makePose = (leftShoulderLowerDeg: number): BodyLandmarks => {
      const halfW = 50;
      const dy = halfW * Math.tan((leftShoulderLowerDeg * Math.PI) / 180);
      return {
        leftShoulder: { x: 300 - halfW, y: 120 + dy, visibility: 0.99 },
        rightShoulder: { x: 300 + halfW, y: 120 - dy, visibility: 0.99 },
        leftHip: { x: 270, y: 280, visibility: 0.99 },
        rightHip: { x: 330, y: 280, visibility: 0.99 },
        leftKnee: null,
        rightKnee: null,
        leftAnkle: null,
        rightAnkle: null,
      };
    };

    const center = { x: 300, y: 200 };
    const leftPose = makePose(8);
    const rightPose = makePose(-4);

    const left0 = calcShoulderTiltDeg(leftPose, "left")!;
    const right0 = calcShoulderTiltDeg(rightPose, "right")!;
    const avg0 = (left0 + right0) / 2;

    const left5 = calcShoulderTiltDeg(rotateBody(leftPose, center, 5), "left")!;
    const right5 = calcShoulderTiltDeg(
      rotateBody(rightPose, center, 5),
      "right"
    )!;
    const avg5 = (left5 + right5) / 2;

    expect(Math.abs(avg5 - avg0)).toBeLessThan(0.1);

    // ρ = +5度を指定した場合は左右それぞれの値も元に戻る
    const left5Corr = calcShoulderTiltDeg(
      rotateBody(leftPose, center, 5),
      "left",
      5
    )!;
    const right5Corr = calcShoulderTiltDeg(
      rotateBody(rightPose, center, 5),
      "right",
      5
    )!;
    expect(left5Corr).toBeCloseTo(left0, 2);
    expect(right5Corr).toBeCloseTo(right0, 2);
  });
});
