import { describe, expect, it } from "vitest";
import {
  averageNearbyCandidates,
  flipLandmarksInCrop,
  unflipLandmarksInCrop,
} from "../src/pose/careful";
import { selectTrack, type TrackCandidate } from "../src/pose/trackSelect";
import type { BodyLandmarks, Rect } from "../src/types";

describe("じっくり分析：selectTrack・反転復元・重み付き平均", () => {
  it("本人が一定の速さで動き、途中の10コマだけ別人（colorSim 0.45）が候補に出るとき、その10コマは -1 か本人になり、前後は本人が選ばれる", () => {
    const n = 30;
    const cands: TrackCandidate[][] = [];
    for (let i = 0; i < n; i++) {
      const selfX = 100 + i * 8;
      if (i >= 10 && i < 20) {
        // 途中の10コマは別人のみ（colorSim 0.45）
        cands.push([
          {
            hip: { x: selfX + 5, y: 200 },
            torso: 60,
            colorSim: 0.45,
            joints: 8,
            score: 0.9,
          },
        ]);
      } else {
        cands.push([
          {
            hip: { x: selfX, y: 200 },
            torso: 60,
            colorSim: 0.92,
            joints: 8,
            score: 0.92,
          },
        ]);
      }
    }

    const picked = selectTrack(cands);
    // 前後（0..9, 20..29）は必ず本人（index 0）が選ばれる
    for (let i = 0; i < 10; i++) expect(picked[i]).toBe(0);
    for (let i = 20; i < n; i++) expect(picked[i]).toBe(0);
    // 途中の10コマ（別人しかない）はすべて -1 になる
    for (let i = 10; i < 20; i++) expect(picked[i]).toBe(-1);
  });

  it("後半の候補に本人と別人の両方があるとき、別人のほうが近くても、色の近い本人が選ばれる", () => {
    const n = 20;
    const cands: TrackCandidate[][] = [];
    for (let i = 0; i < n; i++) {
      if (i < 10) {
        cands.push([
          {
            hip: { x: 200, y: 200 },
            torso: 60,
            colorSim: 0.95,
            joints: 8,
            score: 0.9,
          },
        ]);
      } else {
        // index 0: 別人（位置はすぐ近く 202、色は遠い 0.30）
        // index 1: 本人（位置はやや離れている 235、色は近い 0.95）
        cands.push([
          {
            hip: { x: 202, y: 200 },
            torso: 60,
            colorSim: 0.3,
            joints: 8,
            score: 0.9,
          },
          {
            hip: { x: 235, y: 200 },
            torso: 60,
            colorSim: 0.95,
            joints: 8,
            score: 0.9,
          },
        ]);
      }
    }

    const picked = selectTrack(cands);
    for (let i = 0; i < 10; i++) expect(picked[i]).toBe(0);
    for (let i = 10; i < n; i++) expect(picked[i]).toBe(1);
  });

  it("囲んだコマ（候補が本人のみ・colorSim=1）は必ず本人になる", () => {
    const n = 15;
    const anchorIndices = new Set([0, 7, 14]);
    const cands: TrackCandidate[][] = [];
    for (let i = 0; i < n; i++) {
      if (anchorIndices.has(i)) {
        // 囲んだコマは本人のみ（colorSim=1）
        cands.push([
          {
            hip: { x: 100 + i * 6, y: 200 },
            torso: 60,
            colorSim: 1,
            joints: 8,
            score: 0.95,
          },
        ]);
      } else {
        cands.push([
          {
            hip: { x: 100 + i * 6, y: 200 },
            torso: 60,
            colorSim: 0.9,
            joints: 8,
            score: 0.9,
          },
          {
            hip: { x: 400, y: 200 },
            torso: 60,
            colorSim: 0.4,
            joints: 8,
            score: 0.9,
          },
        ]);
      }
    }

    const picked = selectTrack(cands);
    expect(picked[0]).toBe(0);
    expect(picked[7]).toBe(0);
    expect(picked[14]).toBe(0);
  });

  it("反転した画像の点を戻すと、元の点と一致する", () => {
    const crop: Rect = { x: 120, y: 80, width: 240, height: 320 };
    const original: BodyLandmarks = {
      leftShoulder: { x: 210, y: 140, visibility: 0.95 },
      rightShoulder: { x: 270, y: 145, visibility: 0.92 },
      leftHip: { x: 215, y: 220, visibility: 0.91 },
      rightHip: { x: 265, y: 225, visibility: 0.93 },
      leftKnee: { x: 205, y: 295, visibility: 0.88 },
      rightKnee: { x: 275, y: 300, visibility: 0.89 },
      leftAnkle: { x: 200, y: 365, visibility: 0.86 },
      rightAnkle: { x: 280, y: 370, visibility: 0.87 },
    };

    const flipped = flipLandmarksInCrop(original, crop);
    // 反転すると x と左右が入れ替わっている
    expect(flipped.leftShoulder!.x).toBeCloseTo(2 * 120 + 240 - 270, 6);
    expect(flipped.rightShoulder!.x).toBeCloseTo(2 * 120 + 240 - 210, 6);

    // 戻すと元の点と完全に一致する
    const restored = unflipLandmarksInCrop(flipped, crop);
    for (const key of Object.keys(original) as (keyof BodyLandmarks)[]) {
      expect(restored[key]!.x).toBeCloseTo(original[key]!.x, 6);
      expect(restored[key]!.y).toBeCloseTo(original[key]!.y, 6);
      expect(restored[key]!.visibility).toBeCloseTo(original[key]!.visibility, 6);
    }
  });

  it("腰の差が胴の0.3倍以内の候補だけをスコア重み付き平均し、左右逆の候補も揃えて使う", () => {
    const selected: BodyLandmarks = {
      leftShoulder: { x: 200, y: 100, visibility: 0.8 },
      rightShoulder: { x: 260, y: 100, visibility: 0.8 },
      leftHip: { x: 210, y: 200, visibility: 0.8 },
      rightHip: { x: 250, y: 200, visibility: 0.8 },
      leftKnee: { x: 210, y: 280, visibility: 0.8 },
      rightKnee: { x: 250, y: 280, visibility: 0.8 },
      leftAnkle: { x: 210, y: 360, visibility: 0.8 },
      rightAnkle: { x: 250, y: 360, visibility: 0.8 },
    };
    // 左右逆だが位置は近い候補（torso=100, 腰の差=10 <= 30）
    const nearSwapped: BodyLandmarks = {
      leftShoulder: { x: 270, y: 100, visibility: 0.8 },
      rightShoulder: { x: 210, y: 100, visibility: 0.8 },
      leftHip: { x: 260, y: 200, visibility: 0.8 },
      rightHip: { x: 220, y: 200, visibility: 0.8 },
      leftKnee: { x: 260, y: 280, visibility: 0.8 },
      rightKnee: { x: 220, y: 280, visibility: 0.8 },
      leftAnkle: { x: 260, y: 360, visibility: 0.8 },
      rightAnkle: { x: 220, y: 360, visibility: 0.8 },
    };
    // 遠くの別人（腰の差=100 > 30 → 除外される）
    const farOther: BodyLandmarks = {
      ...selected,
      leftHip: { x: 310, y: 200, visibility: 0.99 },
      rightHip: { x: 350, y: 200, visibility: 0.99 },
    };

    const avg = averageNearbyCandidates(selected, [selected, nearSwapped, farOther]);
    // selected(200) と nearSwappedの右肩(210) が等重みで平均 → 205
    expect(avg.leftShoulder!.x).toBeCloseTo(205, 4);
    expect(avg.rightShoulder!.x).toBeCloseTo(265, 4);
  });
});
