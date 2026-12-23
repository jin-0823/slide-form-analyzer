import { describe, expect, it } from "vitest";
import { fixBriefLeftRightFlips } from "../src/analysis/flipFix";
import type { PoseFrame } from "../src/types";

function makeFrame(
  t: number,
  opts: {
    leftKneeX: number;
    rightKneeX: number;
    leftAnkleX: number;
    rightAnkleX: number;
    leftShoulderX?: number;
    rightShoulderX?: number;
    leftHipX?: number;
    rightHipX?: number;
  }
): PoseFrame {
  return {
    t,
    cropRect: { x: 0, y: 0, width: 500, height: 500 },
    hasAllRequiredJoints: true,
    landmarks: {
      leftShoulder: { x: opts.leftShoulderX ?? 220, y: 100, visibility: 0.95 },
      rightShoulder: { x: opts.rightShoulderX ?? 280, y: 100, visibility: 0.95 },
      leftHip: { x: opts.leftHipX ?? 230, y: 200, visibility: 0.95 },
      rightHip: { x: opts.rightHipX ?? 270, y: 200, visibility: 0.95 },
      leftKnee: { x: opts.leftKneeX, y: 300, visibility: 0.95 },
      rightKnee: { x: opts.rightKneeX, y: 300, visibility: 0.95 },
      leftAnkle: { x: opts.leftAnkleX, y: 400, visibility: 0.95 },
      rightAnkle: { x: opts.rightAnkleX, y: 400, visibility: 0.95 },
    },
  };
}

function makeSequenceWithLowerFlip(
  totalFrames: number,
  flipStart: number,
  flipLen: number
): PoseFrame[] {
  const fps = 30;
  const frames: PoseFrame[] = [];
  for (let i = 0; i < totalFrames; i++) {
    const flipped = i >= flipStart && i < flipStart + flipLen;
    frames.push(
      makeFrame(i / fps, {
        leftKneeX: flipped ? 280 : 220,
        rightKneeX: flipped ? 220 : 280,
        leftAnkleX: flipped ? 290 : 210,
        rightAnkleX: flipped ? 210 : 290,
      })
    );
  }
  return frames;
}

describe("左右反転の一時補正（30コマ/秒・SPEC.md 4.5）", () => {
  it("2コマだけ反転して戻る → 自動で直る", () => {
    const raw = makeSequenceWithLowerFlip(20, 6, 2);
    const res = fixBriefLeftRightFlips(raw, 30);

    expect(res.fixedIntervalCount).toBe(1);
    expect(res.fixedFrameCount).toBe(2);
    expect(res.suspectIntervals).toHaveLength(0);

    // 反転していた 6, 7 コマが元（左=210, 右=290）に戻っている
    expect(res.frames[6].landmarks!.leftAnkle!.x).toBe(210);
    expect(res.frames[6].landmarks!.rightAnkle!.x).toBe(290);
    expect(res.frames[7].landmarks!.leftAnkle!.x).toBe(210);
    expect(res.frames[7].landmarks!.rightAnkle!.x).toBe(290);
  });

  it("6コマ反転して戻る（0.2秒ちょうど）→ 自動で直る", () => {
    const raw = makeSequenceWithLowerFlip(25, 5, 6);
    const res = fixBriefLeftRightFlips(raw, 30);

    expect(res.fixedIntervalCount).toBe(1);
    expect(res.fixedFrameCount).toBe(6);
    expect(res.suspectIntervals).toHaveLength(0);

    for (let i = 5; i < 11; i++) {
      expect(res.frames[i].landmarks!.leftAnkle!.x).toBe(210);
      expect(res.frames[i].landmarks!.rightAnkle!.x).toBe(290);
    }
  });

  it("10コマ反転して戻る（0.2秒超）→ 直さず、疑いのある区間として出る", () => {
    const raw = makeSequenceWithLowerFlip(30, 5, 10);
    const res = fixBriefLeftRightFlips(raw, 30);

    expect(res.fixedIntervalCount).toBe(0);
    expect(res.fixedFrameCount).toBe(0);
    expect(res.suspectIntervals).toHaveLength(1);
    expect(res.suspectIntervals[0].group).toBe("lower");
    expect(res.suspectIntervals[0].frameCount).toBe(10);
    expect(res.suspectIntervals[0].reason).toBe("tooLong");

    // 元の座標のまま自動修正されていないこと
    expect(res.frames[5].landmarks!.leftAnkle!.x).toBe(290);
    expect(res.frames[5].landmarks!.rightAnkle!.x).toBe(210);
  });

  it("20コマ反転し、その途中3コマで両足が重なる → 直さず、20コマ全部が疑いのある区間として出る", () => {
    const fps = 30;
    const raw: PoseFrame[] = [];
    for (let i = 0; i < 40; i++) {
      const inFlip = i >= 10 && i < 30; // 20コマ反転（10..29）
      const overlapping = i >= 18 && i < 21; // 途中3コマで両足が重なる
      if (overlapping) {
        raw.push(
          makeFrame(i / fps, {
            leftKneeX: 250,
            rightKneeX: 250,
            leftAnkleX: 250,
            rightAnkleX: 250,
          })
        );
      } else {
        raw.push(
          makeFrame(i / fps, {
            leftKneeX: inFlip ? 280 : 220,
            rightKneeX: inFlip ? 220 : 280,
            leftAnkleX: inFlip ? 290 : 210,
            rightAnkleX: inFlip ? 210 : 290,
          })
        );
      }
    }

    const res = fixBriefLeftRightFlips(raw, 30);
    expect(res.fixedIntervalCount).toBe(0);
    expect(res.suspectIntervals).toHaveLength(1);
    expect(res.suspectIntervals[0].group).toBe("lower");
    expect(res.suspectIntervals[0].frameCount).toBe(20);
    expect(res.suspectIntervals[0].startIdx).toBe(10);
    expect(res.suspectIntervals[0].endIdx).toBe(29);
  });

  it("最初の5コマだけ反転し、その後1秒以上安定 → 最初の5コマが自動で直る", () => {
    // 最初の5コマ(0..4)だけ反転、その後35コマ(5..39 = 1.17秒)安定
    const raw = makeSequenceWithLowerFlip(40, 0, 5);
    const res = fixBriefLeftRightFlips(raw, 30);

    expect(res.fixedIntervalCount).toBe(1);
    expect(res.fixedFrameCount).toBe(5);
    expect(res.suspectIntervals).toHaveLength(0);
    for (let i = 0; i < 5; i++) {
      expect(res.frames[i].landmarks!.leftAnkle!.x).toBe(210);
      expect(res.frames[i].landmarks!.rightAnkle!.x).toBe(290);
    }
  });

  it("足がなめらかに交差する動き → 自動で直さない", () => {
    // 20コマかけて左足が 210→290、右足が 290→210 へなめらかに交差して通過する
    const fps = 30;
    const raw: PoseFrame[] = [];
    for (let i = 0; i < 21; i++) {
      const ratio = i / 20;
      const leftX = 210 + 80 * ratio;
      const rightX = 290 - 80 * ratio;
      raw.push(
        makeFrame(i / fps, {
          leftKneeX: leftX,
          rightKneeX: rightX,
          leftAnkleX: leftX,
          rightAnkleX: rightX,
        })
      );
    }

    const res = fixBriefLeftRightFlips(raw, 30);
    expect(res.fixedIntervalCount).toBe(0);
    expect(res.fixedFrameCount).toBe(0);
    // 終端まで元の座標のまま保たれていること
    expect(res.frames[0].landmarks!.leftAnkle!.x).toBeCloseTo(210, 5);
    expect(res.frames[20].landmarks!.leftAnkle!.x).toBeCloseTo(290, 5);
  });
});
