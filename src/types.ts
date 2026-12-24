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
export type AnalysisMode = "fast" | "careful";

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
  /** 胴の長さ以上ずれたが、揺れと判断して本人として残したコマか */
  keptAsShake?: boolean;
  /** 検出できなかった理由 */
  rejectReason?: "notDetected" | "hipDrift";
}

/** 8章: 1コマ分の指標 */
export interface FrameMetrics {
  t: number;
  /** ①の元になる足の前後差。正なら右足が前 */
  footGap: number | null;
  /** ⑧の元になる腰の前後差（真横）。正なら右腰が前 */
  hipGap?: number | null;
  /** ⑩ 前後の位置（真横・斜面角θ指定時のみ） */
  foreAft?: number | null;
  /** ② 左膝の角度（度） */
  kneeLeft: number | null;
  /** ② 右膝の角度（度） */
  kneeRight: number | null;
  /** ⑥ 脚の傾き（度）。正なら本人の右への傾き */
  legLean: number | null;
  /** ③ 外足の伸び（フレーム単位の参考値） */
  outerExtend: number | null;
  /** ④ くの字の角度（度） */
  angulation: number | null;
  /** ⑤ すねの角度差（度） */
  shin: number | null;
  /** ⑫ 肩の傾き（度・正面・後ろのみ。正なら内側の肩が下がっている） */
  shoulderTilt?: number | null;
  /** 真横撮影で 5.3 の条件（|左肩x-右肩x|/胴の長さ <= 0.25）を満たしているか */
  isSideAligned?: boolean;
}

/** 8章: 1ターン分の区間と集計値 */
export interface Turn {
  /** ターンの向き。外足は反対側 */
  side: Side;
  startSec: number;
  endSec: number;
  source: "auto" | "manual";
  measurable: boolean;
  values: Partial<Record<MetricId, number>>;
  /** ⑦ ターンの長さ（秒） */
  durationSec?: number;
  /** ⑥ ターン内の脚の傾き最大値（度・絶対値） */
  peakLeanDeg?: number;
  /** ② ターン内の膝角度（真横のみ・左右別） */
  kneeLeft?: number;
  kneeRight?: number;
  /** ⑧ 腰に対する足のずれ（真横・表示のみ） */
  footVsHip?: number;
  /** ⑨ 左右の膝の差（真横・表示のみ） */
  kneeDiff?: number;
  /** ⑩ 前後の位置（真横・表示のみ） */
  foreAft?: number;
  /** ⑫ 肩の傾き（正面・後ろ・表示のみ。度。正なら内側の肩が下がっている） */
  shoulderTilt?: number;
}

/** 8章: カメラの傾き ρ の基準点 */
export interface RollRef {
  t: number;
  deg: number;
}

/** 8章: 指標ごとの左右別集計 */
export type MetricSummary = Record<
  MetricId,
  Record<Side, { value: number | null; turns: number }>
>;

/** 4.1 撮影条件の入力 */
export interface CaptureSettings {
  sport: Sport;
  technique: Technique;
  capture: CaptureType;
  view: ViewType;
  direction?: Direction;
}

/** 8章: アドバイス結果 */
export type Advice =
  | {
      kind: "fix";
      metric: MetricId;
      side: Side;
      basis: "leftRight" | "baseline";
      diff: number;
      score: number;
      turnIndex: number;
    }
  | { kind: "none" }
  | {
      kind: "retake";
      reason: "lowDetection" | "fewTurns" | "viewMismatch";
    };

/** 8章: IndexedDB に保存するセッション記録 */
export interface Session {
  id: string;
  schemaVersion: 1;
  createdAt: string; // ISO 8601
  sport: Sport;
  technique: Technique;
  capture: CaptureType;
  view: ViewType;
  direction?: Direction;
  modelId: string;
  dtype: string;
  /** 分析モード（fast: はやい分析 / careful: じっくり分析。未設定は fast 扱い） */
  mode?: AnalysisMode;
  videoName: string; // 動画本体は保存しない
  videoSize?: number; // 同じ動画の判定用（任意）
  range: { startSec: number; endSec: number };
  fps: FpsOption;
  detectionRate: number; // 0〜1
  rollRefs: RollRef[];
  frames: FrameMetrics[];
  turns: Turn[];
  summary: MetricSummary;
  advice: Advice;
  agreed: boolean | null; // 見た目と合っているか
  coachNote: string;
  /** 最も差が出た場面の骨格重ねJPEG（長い辺640px、画質0.8、data URL・任意） */
  keyframeImage?: string;
}

/** 段階2・3の分析結果（動画再生用の骨格データ＋5章の計算結果＋6章のアドバイス） */
export interface Stage2Result {
  sessionId: string;
  videoName: string;
  videoSize?: number;
  videoWidth: number;
  videoHeight: number;
  settings: CaptureSettings;
  range: { startSec: number; endSec: number };
  fps: FpsOption;
  /** 生の検出フレーム（補正前・左右入替や再計算の元データ） */
  rawFrames: PoseFrame[];
  /** 一時的な左右反転の自動補正後フレーム（4.5 先頭） */
  flipFixedFrames: PoseFrame[];
  /** 左右反転の自動補正結果サマリー */
  flipFixSummary: {
    fixedIntervalCount: number;
    fixedFrameCount: number;
    suspectIntervals: {
      group: "upper" | "lower";
      startSec: number;
      endSec: number;
      frameCount: number;
      reason: "tooLong" | "atBoundary";
    }[];
  };
  /** 整理（補間＋平滑化）後の骨格フレーム */
  smoothedFrames: PoseFrame[];
  /** カメラの傾き ρ の基準点リスト（空なら⑥は参考値） */
  rollRefs: RollRef[];
  /** ⑩ 斜面の角度 θ（度・真横のみ。未指定は null） */
  slopeDeg: number | null;
  /** 1コマごとの指標 */
  frameMetrics: FrameMetrics[];
  /** 検出・編集されたターン一覧 */
  turns: Turn[];
  /** 左右別の集計 */
  summary: MetricSummary;
  /** ⑦ ターンの長さ（左右別中央値・秒） */
  turnDurationSummary: Record<Side, { value: number | null; turns: number }>;
  /** ② 膝の角度（真横のみ・左右別中央値・度） */
  kneeSummary: Record<Side, { value: number | null; turns: number }>;
  /** 5.12 表示だけの指標の集計 */
  displayOnlySummary: {
    /** ⑧ 腰に対する足のずれ（真横・左右別） */
    footVsHip: Record<Side, { value: number | null; turns: number }>;
    /** ⑨ 左右の膝の差（真横・左右別） */
    kneeDiff: Record<Side, { value: number | null; turns: number }>;
    /** ⑩ 前後の位置（真横・左右別） */
    foreAft: Record<Side, { value: number | null; turns: number }>;
    /** ⑪ リズムのばらつき（正面・後ろ、4ターン以上のみ） */
    rhythmCV: number | null;
    /** ⑫ 肩の傾き（正面・後ろ・表示のみ。左・右・左右平均） */
    shoulderTilt: {
      left: { value: number | null; turns: number };
      right: { value: number | null; turns: number };
      avg: number | null;
    };
  };
  /** 必要な8部位がそろったコマ数 / 分析したコマ数（0〜1）。5.3の条件で除いたコマは失敗に数えない */
  detectionRate: number;
  /** 処理にかかった時間（ミリ秒） */
  elapsedMs: number;
  /** 途中で中止されたか */
  cancelled: boolean;
  /** 検出に使用したバックエンド */
  delegate: "GPU" | "CPU" | "WebGPU" | "WASM";
  /** 使用したモデル種別 */
  modelVariant: PoseModelVariant;
  /** 実際に読み込んだモデルの dtype（q4f16 / fp32 / float16 など） */
  dtype: string;
  /** 分析モード（fast / careful） */
  mode?: AnalysisMode;
  /** 使用した切り抜き倍率 */
  cropMultiplier: number;
  /** 1点でも欠けて同じコマを1.5倍枠で検出し直したコマ数 */
  retryCount: number;
}
