/**
 * アプリ全体で使うデータ型定義（設計書 8章 + 段階1の骨格追跡用型）
 */

export type Side = "left" | "right";
export type MetricId = "inner-lead" | "outer-extend" | "angulation" | "shin";
export type Sport = "ski" | "inline";
export type Technique = "carving" | "rail" | "other";
export type CaptureType = "pan" | "follow";
export type ViewType = "side" | "front" | "back";
export type Direction = "toRight" | "toLeft";
export type FpsOption = 15 | 30;
export type PoseModelVariant = "full" | "heavy" | "vitpose";

/** 元動画のピクセル座標（xは右が正、yは下が正） */
export interface Point2D {
  x: number;
  y: number;
}

/** 検出された1つの関節点（元動画のピクセル座標） */
export interface LandmarkPoint extends Point2D {
  visibility: number;
}

/** 元動画のピクセル座標での矩形 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type JointName =
  | "leftShoulder"
  | "rightShoulder"
  | "leftHip"
  | "rightHip"
  | "leftKnee"
  | "rightKnee"
  | "leftAnkle"
  | "rightAnkle";

/** 4.4 で使用する8部位の座標（検出不可・visibility不足は null） */
export type BodyLandmarks = Record<JointName, LandmarkPoint | null>;

/** 1コマ分の骨格検出結果 */
export interface PoseFrame {
  /** 動画内の時刻（秒） */
  t: number;
  /** 検出された骨格。検出失敗または別人判定時は null */
  landmarks: BodyLandmarks | null;
  /** このコマで使った切り抜き領域（元動画のピクセル座標） */
  cropRect: Rect;
  /** 必要な8部位がすべてそろっているか */
  hasAllRequiredJoints: boolean;
  /** 検出できなかった理由 */
  rejectReason?: "notDetected" | "hipDrift";
}

/** 段階1の分析結果 */
export interface Stage1Result {
  videoName: string;
  videoWidth: number;
  videoHeight: number;
  range: { startSec: number; endSec: number };
  fps: FpsOption;
  frames: PoseFrame[];
  /** 必要な8部位がそろったコマ数 / 分析したコマ数（0〜1） */
  detectionRate: number;
  /** 処理にかかった時間（ミリ秒） */
  elapsedMs: number;
  /** 途中で中止されたか */
  cancelled: boolean;
  /** 検出に使用したバックエンド（GPU / CPU / WebGPU / WASM） */
  delegate: "GPU" | "CPU" | "WebGPU" | "WASM";
  /** 使用したモデル種別 */
  modelVariant: PoseModelVariant;
  /** 使用した切り抜き倍率 */
  cropMultiplier: number;
}
