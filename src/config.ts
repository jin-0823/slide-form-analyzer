/**
 * 設計書で【仮】とされている調整前提の定数および共通設定をまとめる場所。
 * 実際の動画での検証結果をもとに見直す。
 */

export const CONFIG = {
  // 4.1 入力範囲
  MAX_RANGE_SEC: 20,
  DEFAULT_RANGE_SEC: 10,

  // 4.2 コマの取り出し
  DEFAULT_FPS: 30 as 15 | 30,

  // 4.3 切り抜きと検出
  /** 最初のコマで、囲まれた四角を縦横に広げる倍率 */
  CROP_INITIAL_SCALE: 1.5,
  /** 検出時に長い辺を合わせるサイズ（px） */
  CROP_MAX_EDGE_PX: 640,
  /** 次のコマの切り抜き一辺 = 検出した体の縦の長さ × この倍率 */
  CROP_BODY_HEIGHT_MULTIPLIER: 2.0,
  /** 【仮】切り抜き中央から腰の中心がこの倍率 × 胴の長さ以上ずれたら別人とみなして null にする */
  HIP_DRIFT_TORSO_RATIO: 1.0,
  /** 連続して検出できなかったときに囲み直しを求めるコマ数 */
  MAX_CONSECUTIVE_MISSES: 10,

  // 4.5 データの整理
  /** 【仮】この値未満の visibility の点は null にする */
  MIN_VISIBILITY: 0.5,

  // 5.11 検出率
  /** 【仮】この値未満の検出率では撮り直しを案内する */
  MIN_DETECTION_RATE: 0.7,
} as const;

/**
 * 4.4 使う点のランドマーク番号（左右は滑走者本人の左右）
 */
export const LANDMARK_INDEX = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftHip: 23,
  rightHip: 24,
  leftKnee: 25,
  rightKnee: 26,
  leftAnkle: 27,
  rightAnkle: 28,
} as const;
