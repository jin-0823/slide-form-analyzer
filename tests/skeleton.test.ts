import { describe, expect, it } from "vitest";
import type { BodyLandmarks, Rect } from "../src/types";
import { computeSkeletonStyle, computeZoomViewRect } from "../src/ui/skeleton";

function makeBody(torsoPx: number, ankleY: number): BodyLandmarks {
  const shoulderY = 200;
  const hipY = shoulderY + torsoPx;
  return {
    leftShoulder: { x: 480, y: shoulderY, visibility: 0.95 },
    rightShoulder: { x: 520, y: shoulderY, visibility: 0.95 },
    leftHip: { x: 485, y: hipY, visibility: 0.95 },
    rightHip: { x: 515, y: hipY, visibility: 0.95 },
    leftKnee: { x: 485, y: (hipY + ankleY) / 2, visibility: 0.95 },
    rightKnee: { x: 515, y: (hipY + ankleY) / 2, visibility: 0.95 },
    leftAnkle: { x: 485, y: ankleY, visibility: 0.95 },
    rightAnkle: { x: 515, y: ankleY, visibility: 0.95 },
  };
}

describe("骨格表示のサイズと拡大（計算には影響しない表示ロジック）", () => {
  it("点の半径は胴の長さの6%で、画面上 1.5px〜6px に収まり白ふちは1px以下", () => {
    // 胴の長さ 50px（等倍）→ 6% = 3.0px
    const mid = computeSkeletonStyle({
      landmarks: makeBody(50, 320),
      canvasToScreenRatio: 1,
      dotSize: "medium",
    });
    expect(mid.screenRadiusPx).toBeCloseTo(3.0, 4);
    expect(mid.jointStrokeWidth).toBeLessThanOrEqual(1.0);

    // 胴が非常に小さい（10px）→ 最小 1.5px
    const min = computeSkeletonStyle({
      landmarks: makeBody(10, 230),
      canvasToScreenRatio: 1,
      dotSize: "medium",
    });
    expect(min.screenRadiusPx).toBeCloseTo(1.5, 4);

    // 胴が非常に大きい（300px）→ 最大 6.0px
    const max = computeSkeletonStyle({
      landmarks: makeBody(300, 700),
      canvasToScreenRatio: 1,
      dotSize: "medium",
    });
    expect(max.screenRadiusPx).toBeCloseTo(6.0, 4);

    // 小 < 中 < 大 になる
    const sm = computeSkeletonStyle({
      landmarks: makeBody(50, 320),
      canvasToScreenRatio: 1,
      dotSize: "small",
    });
    const lg = computeSkeletonStyle({
      landmarks: makeBody(50, 320),
      canvasToScreenRatio: 1,
      dotSize: "large",
    });
    expect(sm.screenRadiusPx).toBeLessThan(mid.screenRadiusPx);
    expect(mid.screenRadiusPx).toBeLessThan(lg.screenRadiusPx);
  });

  it("選手を拡大ON時は選手を中心に画面高さの約7割に映る矩形を返す", () => {
    // 体高 = 200〜410 = 210px → 7割に映すには切り出し高さ 210 / 0.7 = 300px
    const body = makeBody(90, 410);
    const crop: Rect = { x: 300, y: 150, width: 400, height: 400 };
    const zoom = computeZoomViewRect({
      landmarks: body,
      cropRect: crop,
      videoWidth: 1920,
      videoHeight: 1080,
      targetHeightRatio: 0.7,
    });
    expect(zoom.height).toBeCloseTo(300, 1);
    // 選手中心Y = (200 + 410) / 2 = 305
    expect(zoom.y + zoom.height / 2).toBeCloseTo(305, 1);
  });
});
