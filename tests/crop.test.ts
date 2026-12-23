import { describe, expect, it } from "vitest";
import {
  computeBodyCropRect,
  computeNextCropRect,
  computeScaledSize,
  expandInitialRect,
  hasAllRequiredJoints,
  isHipDriftExceeded,
  mapCropNormalizedToVideoPixel,
} from "../src/pose/crop";
import type { BodyLandmarks, Rect } from "../src/types";
import { buildFrameTimestamps } from "../src/video/frames";

function makeFullLandmarks(centerX: number, topY: number, height: number): BodyLandmarks {
  const hipY = topY + height * 0.45;
  const kneeY = topY + height * 0.72;
  const ankleY = topY + height;
  return {
    leftShoulder: { x: centerX - 15, y: topY, visibility: 0.95 },
    rightShoulder: { x: centerX + 15, y: topY, visibility: 0.95 },
    leftHip: { x: centerX - 10, y: hipY, visibility: 0.95 },
    rightHip: { x: centerX + 10, y: hipY, visibility: 0.95 },
    leftKnee: { x: centerX - 10, y: kneeY, visibility: 0.95 },
    rightKnee: { x: centerX + 10, y: kneeY, visibility: 0.95 },
    leftAnkle: { x: centerX - 10, y: ankleY, visibility: 0.95 },
    rightAnkle: { x: centerX + 10, y: ankleY, visibility: 0.95 },
  };
}

describe("切り抜きと座標変換（4.3・横3：縦4）", () => {
  it("切り抜き：どの位置（中央・左上端・右下端）でも横：縦が 3：4（0.75）になる", () => {
    const centerBox = expandInitialRect(
      { x: 400, y: 200, width: 100, height: 200 },
      1920,
      1080
    );
    expect(centerBox.width / centerBox.height).toBeCloseTo(0.75, 5);

    const topLeftBox = expandInitialRect(
      { x: 0, y: 0, width: 120, height: 100 },
      1920,
      1080
    );
    expect(topLeftBox.width / topLeftBox.height).toBeCloseTo(0.75, 5);

    const edgeLm = makeFullLandmarks(1900, 900, 160);
    const bodyCrop = computeBodyCropRect(edgeLm)!;
    expect(bodyCrop.width / bodyCrop.height).toBeCloseTo(0.75, 5);

    const nextCrop = computeNextCropRect(bodyCrop, edgeLm, 1920, 1080)!;
    expect(nextCrop.width / nextCrop.height).toBeCloseTo(0.75, 5);
  });

  it("長い辺が640pxになるようにリサイズする", () => {
    expect(computeScaledSize(300, 400)).toEqual({ width: 480, height: 640 });
    expect(computeScaledSize(400, 800)).toEqual({ width: 320, height: 640 });
  });

  it("切り抜き内の正規化座標を元動画のピクセル座標に戻す", () => {
    const crop: Rect = { x: 200, y: 100, width: 300, height: 400 };
    const pt = mapCropNormalizedToVideoPixel(0.5, 0.25, crop);
    expect(pt.x).toBeCloseTo(350, 5);
    expect(pt.y).toBeCloseTo(200, 5);
  });

  it("次のコマの切り抜きは腰の中心を使い、縦1.6倍の目標値を前の値と平均して3:4を保つ", () => {
    const prevCrop: Rect = { x: 300, y: 200, width: 300, height: 400 };
    // 体の縦の広がり = 200 → 目標縦 = 200 * 1.6 = 320 → 前の400と平均して 360、横 = 270
    const landmarks = makeFullLandmarks(500, 300, 200);
    const next = computeNextCropRect(prevCrop, landmarks, 1920, 1080)!;
    expect(next.height).toBeCloseTo(360, 5);
    expect(next.width).toBeCloseTo(270, 5);
    expect(next.x + next.width / 2).toBeCloseTo(500, 5);
    expect(next.y + next.height / 2).toBeCloseTo(390, 5);
  });

  it("足首が欠けているコマでは切り抜き枠を急に縮小しない", () => {
    const prevCrop: Rect = { x: 300, y: 200, width: 300, height: 400 };
    const partial = makeFullLandmarks(500, 300, 200);
    partial.leftAnkle = null;
    partial.rightAnkle = null;
    const next = computeNextCropRect(prevCrop, partial, 1920, 1080)!;
    expect(next.height).toBeCloseTo(400, 5);
    expect(next.width).toBeCloseTo(300, 5);
  });

  it("腰の中心が切り抜き中央から胴の長さ以上ずれたら別人と判定する", () => {
    const crop: Rect = { x: 350, y: 200, width: 300, height: 400 }; // 中央 (500, 400)
    const okLandmarks = makeFullLandmarks(520, 310, 200);
    expect(isHipDriftExceeded(crop, okLandmarks)).toBe(false);

    const driftedLandmarks = makeFullLandmarks(600, 310, 200);
    expect(isHipDriftExceeded(crop, driftedLandmarks)).toBe(true);
  });

  it("8部位すべてがそろっているかを判定する", () => {
    const full = makeFullLandmarks(500, 300, 200);
    expect(hasAllRequiredJoints(full)).toBe(true);
    full.rightAnkle = null;
    expect(hasAllRequiredJoints(full)).toBe(false);
  });
});

describe("フレーム時刻の生成（4.2）", () => {
  it("30fps と 15fps で指定範囲の時刻列を生成する", () => {
    const t30 = buildFrameTimestamps(0, 1, 30);
    expect(t30.length).toBe(31);
    expect(t30[0]).toBe(0);
    expect(t30[t30.length - 1]).toBe(1);

    const t15 = buildFrameTimestamps(2, 4, 15);
    expect(t15.length).toBe(31);
    expect(t15[0]).toBe(2);
    expect(t15[t15.length - 1]).toBe(4);
  });
});
