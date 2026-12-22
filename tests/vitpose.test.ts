import { describe, expect, it } from "vitest";
import { decodeVitPoseHeatmapData } from "../src/pose/vitpose";
import type { Rect } from "../src/types";

describe("ViTPose ヒートマップのデコード", () => {
  it("ピーク位置を元動画のピクセル座標に変換し、サブピクセル補正を行う", () => {
    // 2クラス、高さ4、幅4 の簡易ヒートマップ
    const dims = [1, 2, 4, 4];
    const data = new Float32Array(2 * 4 * 4);

    // クラス0: (x=1, y=2) にピーク 0.9、右隣(x=2, y=2)が 0.4、左隣(x=0, y=2)が 0.1 → x方向 +0.25 補正
    data[0 * 16 + 2 * 4 + 1] = 0.9;
    data[0 * 16 + 2 * 4 + 2] = 0.4;
    data[0 * 16 + 2 * 4 + 0] = 0.1;

    // クラス1: (x=3, y=0) にピーク 0.75（端なので補正なし）
    data[1 * 16 + 0 * 4 + 3] = 0.75;

    const crop: Rect = { x: 100, y: 200, width: 400, height: 400 };
    const kps = decodeVitPoseHeatmapData(data, dims, crop);

    expect(kps).toHaveLength(2);
    // px = 1.25 → (1.25 + 0.5) / 4 * 400 + 100 = 275
    expect(kps[0].x).toBeCloseTo(275, 4);
    // py = 2.0 → (2.0 + 0.5) / 4 * 400 + 200 = 450
    expect(kps[0].y).toBeCloseTo(450, 4);
    expect(kps[0].score).toBeCloseTo(0.9, 4);

    // px = 3 → (3.5 / 4) * 400 + 100 = 450
    expect(kps[1].x).toBeCloseTo(450, 4);
    // py = 0 → (0.5 / 4) * 400 + 200 = 250
    expect(kps[1].y).toBeCloseTo(250, 4);
    expect(kps[1].score).toBeCloseTo(0.75, 4);
  });
});
