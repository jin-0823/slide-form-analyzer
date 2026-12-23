import { describe, expect, it } from "vitest";
import {
  computeBodyCropRect,
  computeNextCropState,
  computeScaledSize,
  countDetectedJoints,
  detectInitialOrReselectFrame,
  evaluateStrangerCheck,
  expandCropAroundCenter,
  expandInitialRect,
  getHipCenter,
  hasAllRequiredJoints,
  isHipDriftExceeded,
  mapCropNormalizedToVideoPixel,
} from "../src/pose/crop";
import type { BodyLandmarks, JointName, Point2D, Rect } from "../src/types";
import { buildFrameTimestamps } from "../src/video/frames";

const ALL_JOINTS: JointName[] = [
  "leftShoulder",
  "rightShoulder",
  "leftHip",
  "rightHip",
  "leftKnee",
  "rightKnee",
  "leftAnkle",
  "rightAnkle",
];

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

/**
 * 脚の長さ 100・胴 60 の骨格を指定の脚傾き角（度）・上体傾き角（脚の45%）で生成する。
 */
function makeLeaningSkier(
  hipX: number,
  hipY: number,
  legAngleDeg: number
): BodyLandmarks {
  const legLen = 100;
  const torsoLen = 60;
  const legRad = (legAngleDeg * Math.PI) / 180;
  const torsoRad = (legAngleDeg * 0.45 * Math.PI) / 180;

  // 脚の傾きが正のとき、足首は腰より左下、肩は腰より右上
  const ankleMidX = hipX - legLen * Math.sin(legRad);
  const ankleMidY = hipY + legLen * Math.cos(legRad);
  const kneeMidX = (hipX + ankleMidX) / 2;
  const kneeMidY = (hipY + ankleMidY) / 2;
  const shMidX = hipX + torsoLen * Math.sin(torsoRad);
  const shMidY = hipY - torsoLen * Math.cos(torsoRad);

  return {
    leftShoulder: { x: shMidX - 14, y: shMidY, visibility: 0.95 },
    rightShoulder: { x: shMidX + 14, y: shMidY, visibility: 0.95 },
    leftHip: { x: hipX - 10, y: hipY, visibility: 0.95 },
    rightHip: { x: hipX + 10, y: hipY, visibility: 0.95 },
    leftKnee: { x: kneeMidX - 10, y: kneeMidY, visibility: 0.95 },
    rightKnee: { x: kneeMidX + 10, y: kneeMidY, visibility: 0.95 },
    leftAnkle: { x: ankleMidX - 10, y: ankleMidY, visibility: 0.95 },
    rightAnkle: { x: ankleMidX + 10, y: ankleMidY, visibility: 0.95 },
  };
}

function maskOutsideCrop(lm: BodyLandmarks, crop: Rect): BodyLandmarks {
  const out = {} as BodyLandmarks;
  for (const j of ALL_JOINTS) {
    const pt = lm[j];
    if (
      pt &&
      pt.x >= crop.x &&
      pt.x <= crop.x + crop.width &&
      pt.y >= crop.y &&
      pt.y <= crop.y + crop.height
    ) {
      out[j] = pt;
    } else {
      out[j] = null;
    }
  }
  return out;
}

describe("切り抜きと座標変換（4.3・横3：縦4・体中心追跡）", () => {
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

    const next = computeNextCropState({
      prevCrop: bodyCrop,
      landmarks: edgeLm,
      prevHipCenter: getHipCenter(edgeLm),
      lastFullHeight: bodyCrop.height,
    });
    expect(next.crop.width / next.crop.height).toBeCloseTo(0.75, 5);
  });

  it("脚100・胴60で最大60度・3.4秒周期・30fps 301コマ傾けても全コマで8点が枠に入る", () => {
    const initialBody = makeLeaningSkier(500, 400, 0);
    let crop = computeBodyCropRect(initialBody, 1.8)!;
    let lastFullHeight = crop.height;
    let prevHip: Point2D | null = null;

    for (let i = 0; i <= 300; i++) {
      const t = i / 30;
      const angle = 60 * Math.sin((2 * Math.PI * t) / 3.4);
      const gt = makeLeaningSkier(500, 400, angle);
      const observed = maskOutsideCrop(gt, crop);

      expect(countDetectedJoints(observed)).toBe(8);

      const next = computeNextCropState({
        prevCrop: crop,
        landmarks: observed,
        prevHipCenter: prevHip,
        lastFullHeight,
        multiplier: 1.8,
      });
      crop = next.crop;
      lastFullHeight = next.lastFullHeight;
      prevHip = getHipCenter(observed);
    }
  });

  it("腰を上下左右に40px揺らしても、全コマで8点が枠に入る", () => {
    const startX = 500;
    const startY = 400 + 40;
    const initialBody = makeLeaningSkier(startX, startY, 0);
    let crop = computeBodyCropRect(initialBody, 1.8)!;
    let lastFullHeight = crop.height;
    let prevHip: Point2D | null = null;

    for (let i = 0; i <= 300; i++) {
      const t = i / 30;
      const angle = 60 * Math.sin((2 * Math.PI * t) / 3.4);
      const hipX = 500 + 40 * Math.sin((2 * Math.PI * t) / 1.7);
      const hipY = 400 + 40 * Math.cos((2 * Math.PI * t) / 1.3);
      const gt = makeLeaningSkier(hipX, hipY, angle);
      const observed = maskOutsideCrop(gt, crop);

      expect(countDetectedJoints(observed)).toBe(8);

      const next = computeNextCropState({
        prevCrop: crop,
        landmarks: observed,
        prevHipCenter: prevHip,
        lastFullHeight,
        multiplier: 1.8,
      });
      crop = next.crop;
      lastFullHeight = next.lastFullHeight;
      prevHip = getHipCenter(observed);
    }
  });

  it("足首が欠けたコマが続いても、枠は小さくならない（1.15倍拡大・上限1.5倍）", () => {
    const full = makeFullLandmarks(500, 300, 200);
    let crop = computeBodyCropRect(full, 1.8)!;
    const lastFullHeight = crop.height;
    const prevHip = getHipCenter(full);

    const partial = makeFullLandmarks(500, 300, 200);
    partial.leftAnkle = null;
    partial.rightAnkle = null;

    let prevH = crop.height;
    for (let i = 0; i < 6; i++) {
      const next = computeNextCropState({
        prevCrop: crop,
        landmarks: partial,
        prevHipCenter: prevHip,
        lastFullHeight,
        multiplier: 1.8,
      });
      expect(next.crop.height).toBeGreaterThanOrEqual(prevH - 1e-6);
      expect(next.crop.height).toBeLessThanOrEqual(lastFullHeight * 1.5 + 1e-6);
      prevH = next.crop.height;
      crop = next.crop;
    }
    expect(crop.height).toBeCloseTo(lastFullHeight * 1.5, 4);
  });

  it("検出し直しで大きい枠を採用した次コマでも、縦の長さは lastFullHeight * 1.5 の上限まで戻る", () => {
    const lastFullHeight = 300;
    // 検出し直しで 1.5倍より大きい枠（例: 540 = 1.8倍）を採用した想定
    const oversizedCrop: Rect = { x: 200, y: 100, width: 405, height: 540 };
    const partial = makeFullLandmarks(400, 200, 180);
    partial.rightAnkle = null;

    const next = computeNextCropState({
      prevCrop: oversizedCrop,
      landmarks: partial,
      prevHipCenter: getHipCenter(partial),
      lastFullHeight,
      multiplier: 1.8,
    });
    expect(next.crop.height).toBeCloseTo(lastFullHeight * 1.5, 4);
  });

  it("初回1回目で8点そろわないとき、1.5倍で再検出し、それでもそろわなければ初期枠をそのまま使う", async () => {
    const initialCrop: Rect = { x: 350, y: 200, width: 300, height: 400 };
    const partial = makeFullLandmarks(500, 300, 180);
    partial.leftAnkle = null;

    const calledCrops: Rect[] = [];
    const res = await detectInitialOrReselectFrame({
      initialCrop,
      multiplier: 1.8,
      detect: async (crop) => {
        calledCrops.push(crop);
        return { landmarks: partial, hasAllRequiredJoints: false };
      },
    });

    expect(calledCrops).toHaveLength(2);
    // 2回目は同じ中心で1.5倍（高さ600）
    expect(calledCrops[1].height).toBeCloseTo(600, 4);
    expect(res.retried).toBe(true);
    // それでも8点そろわなかったので、囲んだ四角から作った初期枠をそのまま使う
    expect(res.crop).toEqual(initialCrop);
  });

  it("別人判定：体が60度傾いただけでは別人にならない", () => {
    const prevBody = makeLeaningSkier(500, 400, 56);
    const curBody = makeLeaningSkier(500, 400, 60);
    const crop = computeBodyCropRect(prevBody, 1.8)!;
    const prevHip = getHipCenter(prevBody);

    expect(isHipDriftExceeded(crop, curBody, prevHip, prevBody, 0)).toBe(false);

    // 大きく離れた別の人（胴の長さ=60px×3倍=180px離れた位置）は別人になる
    const otherPerson = makeLeaningSkier(680, 400, 0);
    expect(isHipDriftExceeded(crop, otherPerson, prevHip, prevBody, 0)).toBe(true);
  });

  it("別人判定：胴60・脚100の骨格で画面全体が 65px, 90px, -90px, 130px ずれても本人として続けて検出できる", () => {
    let hipX = 500;
    const hipY = 400;
    let lastFull = makeLeaningSkier(hipX, hipY, 15);
    let prevHip = getHipCenter(lastFull);
    let crop = computeBodyCropRect(lastFull, 1.8)!;

    const shifts = [65, 90, -90, 130];
    for (let i = 0; i < shifts.length; i++) {
      hipX += shifts[i];
      // わずかに動きつつ画面全体が大きく揺れたケース
      const cur = makeLeaningSkier(hipX, hipY, 15 + (i + 1) * 1.5);
      const res = evaluateStrangerCheck(crop, cur, {
        prevHipCenter: prevHip,
        lastFullLandmarks: lastFull,
        consecutiveMisses: 0,
      });
      expect(res.isStranger).toBe(false);
      expect(res.keptAsShake).toBe(true);
      prevHip = getHipCenter(cur);
      lastFull = cur;
      crop = computeBodyCropRect(cur, 1.8)!;
    }
  });

  it("別人判定：胴の長さが半分の人に切り替わったら別人になる", () => {
    const ref = makeLeaningSkier(500, 400, 0); // 胴60
    const crop = computeBodyCropRect(ref, 1.8)!;
    const prevHip = getHipCenter(ref);

    // 胴の長さが半分（30px）の別の人が 70px 離れた位置に現れる
    const halfTorsoPerson: BodyLandmarks = {
      leftShoulder: { x: 563, y: 370, visibility: 0.95 },
      rightShoulder: { x: 577, y: 370, visibility: 0.95 },
      leftHip: { x: 565, y: 400, visibility: 0.95 },
      rightHip: { x: 575, y: 400, visibility: 0.95 },
      leftKnee: { x: 565, y: 425, visibility: 0.95 },
      rightKnee: { x: 575, y: 425, visibility: 0.95 },
      leftAnkle: { x: 565, y: 450, visibility: 0.95 },
      rightAnkle: { x: 575, y: 450, visibility: 0.95 },
    };

    const res = evaluateStrangerCheck(crop, halfTorsoPerson, {
      prevHipCenter: prevHip,
      lastFullLandmarks: ref,
      consecutiveMisses: 0,
    });
    expect(res.isStranger).toBe(true);
  });

  it("別人判定：45度傾いて滑っている途中でまっすぐ立つ人に胴1.5倍の距離で切り替わったら別人になる", () => {
    const leaning45 = makeLeaningSkier(500, 400, 45);
    const crop = computeBodyCropRect(leaning45, 1.8)!;
    const prevHip = getHipCenter(leaning45);

    // まっすぐ立つ人（0度）が胴の長さ(60)の1.5倍 = 90px 離れた位置に現れる
    const uprightStranger = makeLeaningSkier(590, 400, 0);
    const res = evaluateStrangerCheck(crop, uprightStranger, {
      prevHipCenter: prevHip,
      lastFullLandmarks: leaning45,
      consecutiveMisses: 0,
    });
    expect(res.isStranger).toBe(true);
  });

  it("別人判定：ずれが胴の長さ未満なら今までと同じく本人（keptAsShake=false）になる", () => {
    const ref = makeLeaningSkier(500, 400, 45);
    const crop = computeBodyCropRect(ref, 1.8)!;
    const prevHip = getHipCenter(ref);

    // ずれ 50px（胴の長さ 60px 未満）
    const near = makeLeaningSkier(550, 400, 0);
    const res = evaluateStrangerCheck(crop, near, {
      prevHipCenter: prevHip,
      lastFullLandmarks: ref,
      consecutiveMisses: 0,
    });
    expect(res.isStranger).toBe(false);
    expect(res.keptAsShake).toBe(false);
  });

  it("長い辺が640pxになるようにリサイズする・1.5倍再検出枠も3:4を保つ", () => {
    expect(computeScaledSize(300, 400)).toEqual({ width: 480, height: 640 });
    const base: Rect = { x: 100, y: 100, width: 300, height: 400 };
    const expanded = expandCropAroundCenter(base, 1.5);
    expect(expanded.height).toBeCloseTo(600, 5);
    expect(expanded.width).toBeCloseTo(450, 5);
    expect(expanded.x + expanded.width / 2).toBeCloseTo(250, 5);
    expect(expanded.y + expanded.height / 2).toBeCloseTo(300, 5);
  });

  it("切り抜き内の正規化座標を元動画のピクセル座標に戻す", () => {
    const crop: Rect = { x: 200, y: 100, width: 300, height: 400 };
    const pt = mapCropNormalizedToVideoPixel(0.5, 0.25, crop);
    expect(pt.x).toBeCloseTo(350, 5);
    expect(pt.y).toBeCloseTo(200, 5);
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
