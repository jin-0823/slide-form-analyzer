import { describe, expect, it } from "vitest";
import {
  pickEvenlySpacedIndices,
  summarizeModelVerification,
  transformLandmarksToCropCanvas,
  type ModelSampleResult,
} from "../src/analysis/verify";
import type { BodyLandmarks, Rect } from "../src/types";

describe("骨格の正しさ確認（20コマ抽出・座標変換・集計）", () => {
  it("等間隔で20コマのインデックスを先頭〜末尾まで重複なく選ぶ", () => {
    const idx300 = pickEvenlySpacedIndices(300, 20);
    expect(idx300).toHaveLength(20);
    expect(idx300[0]).toBe(0);
    expect(idx300[19]).toBe(299);
    expect(new Set(idx300).size).toBe(20);

    // 20コマ未満なら全コマ返す
    expect(pickEvenlySpacedIndices(5, 20)).toEqual([0, 1, 2, 3, 4]);
    expect(pickEvenlySpacedIndices(0, 20)).toEqual([]);
  });

  it("切り抜き領域の骨格を拡大キャンバス座標に変換する", () => {
    const crop: Rect = { x: 100, y: 200, width: 200, height: 200 };
    const lm: BodyLandmarks = {
      leftShoulder: { x: 200, y: 250, visibility: 0.9 },
      rightShoulder: null,
      leftHip: null,
      rightHip: null,
      leftKnee: null,
      rightKnee: null,
      leftAnkle: null,
      rightAnkle: null,
    };
    const mapped = transformLandmarksToCropCanvas(lm, crop, 400, 400)!;
    expect(mapped.leftShoulder!.x).toBeCloseTo(200, 5);
    expect(mapped.leftShoulder!.y).toBeCloseTo(100, 5);
    expect(mapped.rightShoulder).toBeNull();
  });

  it("モデル別の3種類の割合・検出率・8部位スコア平均を正しく集計する", () => {
    const crop: Rect = { x: 0, y: 0, width: 100, height: 100 };
    const samples: ModelSampleResult[] = [
      {
        t: 0,
        cropRect: crop,
        landmarks: null,
        hasAllRequiredJoints: true,
        rawScores: {
          leftShoulder: 0.9,
          rightShoulder: 0.8,
          leftHip: 0.7,
          rightHip: 0.6,
          leftKnee: 0.8,
          rightKnee: 0.8,
          leftAnkle: 0.7,
          rightAnkle: 0.5,
        },
      },
      {
        t: 0.5,
        cropRect: crop,
        landmarks: null,
        hasAllRequiredJoints: false,
        rawScores: {
          leftShoulder: 0.7,
          rightShoulder: 0.6,
          leftHip: 0.5,
          rightHip: 0.4,
          leftKnee: 0.6,
          rightKnee: 0.6,
          leftAnkle: 0.3,
          rightAnkle: null,
        },
      },
    ];

    const summary = summarizeModelVerification(
      samples,
      ["ok", "swapped"],
      {
        modelName: "ViTPose",
        dtype: "fp32",
        backend: "WebGPU",
        elapsedMs: 1000,
      }
    );

    expect(summary.reviewedCount).toBe(2);
    expect(summary.okRatio).toBeCloseTo(0.5, 5);
    expect(summary.shiftedRatio).toBeCloseTo(0, 5);
    expect(summary.swappedRatio).toBeCloseTo(0.5, 5);
    expect(summary.detectionRate).toBeCloseTo(0.5, 5);
    expect(summary.msPerFrame).toBeCloseTo(500, 5);
    expect(summary.jointScoreMeans.leftShoulder).toBeCloseTo(0.8, 5);
    expect(summary.jointScoreMeans.leftAnkle).toBeCloseTo(0.5, 5);
    // null のコマは母数に含めず 0.5 の平均になる
    expect(summary.jointScoreMeans.rightAnkle).toBeCloseTo(0.5, 5);
  });
});
