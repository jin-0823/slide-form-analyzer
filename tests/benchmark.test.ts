import { describe, expect, it } from "vitest";
import {
  BENCHMARK_ITEMS,
  calcTotalEstimatedMb,
  evaluateSlowAnalysisWarning,
  formatBenchmarkCopyText,
} from "../src/ui/benchmark";

describe("端末ベンチマーク・分析時間警告", () => {
  it("vitpose-plus-small-ONNX に COCO 用の dataset_index = 0 が設定されている", () => {
    const plusItems = BENCHMARK_ITEMS.filter(
      (i) => i.kind === "vitpose-plus-small"
    );
    expect(plusItems.length).toBe(2);
    for (const item of plusItems) {
      expect(item.datasetIndex).toBe(0);
    }
  });

  it("選択した項目の合計容量を正しく計算できる", () => {
    const allIds = BENCHMARK_ITEMS.map((i) => i.id);
    expect(calcTotalEstimatedMb(allIds)).toBe(50 + 344 + 88 + 133 + 42 + 30);
    expect(calcTotalEstimatedMb(["vitpose-base-q4f16-webgpu", "mediapipe-heavy"])).toBe(80);
  });

  it("最初の3コマの平均が3秒を超えたら警告と残り目安分数を返す", () => {
    // 3秒以下は警告しない
    const fast = evaluateSlowAnalysisWarning([1200, 1000, 1100], 300);
    expect(fast.shouldWarn).toBe(false);

    // 平均5秒、全300コマ → 残り297コマ × 5秒 = 1485秒 ≒ 25分
    const slow = evaluateSlowAnalysisWarning([6000, 4500, 4500], 300);
    expect(slow.shouldWarn).toBe(true);
    expect(slow.avgSec).toBeCloseTo(5.0, 2);
    expect(slow.estimatedMinutes).toBe(25);
  });

  it("端末情報と測定結果のコピー文面を生成できる", () => {
    const text = formatBenchmarkCopyText(
      {
        hasWebGpu: true,
        hasShaderF16: true,
        gpuName: "PowerVR Test",
        cpuThreads: 8,
        crossOriginIsolated: false,
      },
      [
        {
          itemId: "vitpose-base-q4f16-webgpu",
          label: "vitpose-base-simple (q4f16 / WebGPU)",
          estimatedMb: 50,
          loadMs: 1200,
          firstRunMs: 4500,
          avg2to4Ms: 320,
          coordsText: "左肩(100,80)",
          error: null,
        },
      ]
    );
    expect(text).toContain("WebGPU: あり");
    expect(text).toContain("shader-f16: あり");
    expect(text).toContain("PowerVR Test");
    expect(text).toContain("CPUスレッド数: 8");
    expect(text).toContain("crossOriginIsolated: false");
    expect(text).toContain("左肩(100,80)");
  });
});
