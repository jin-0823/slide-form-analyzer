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
  /** 切り抜きの縦横比（横：縦 = 3：4） */
  CROP_ASPECT_RATIO: 0.75,
  /** 【仮】次のコマの切り抜き縦長さ = max(縦広がり, 横広がり / 0.75) × この倍率 */
  CROP_BODY_HEIGHT_MULTIPLIER: 1.8,
  /** 【仮】1点でも欠けたコマで次の枠の縦長さを広げる倍率 */
  CROP_MISSING_EXPAND_SCALE: 1.15,
  /** 【仮】欠け時の枠拡大の上限（最後に8点そろったときの縦長さに対する倍率） */
  CROP_MISSING_MAX_SCALE: 1.5,
  /** 1点でも欠けたコマで同コマを1回だけ検出し直すときの枠拡大倍率 */
  CROP_RETRY_EXPAND_SCALE: 1.5,
  /** 【仮】腰の中心が直前（初回・囲み直し直後は枠中央）からこの倍率 × 胴の長さ以上ずれたら詳細判定を行う */
  HIP_DRIFT_TORSO_RATIO: 1.0,
  /** 【仮】別人判定(a) 胴の長さの比の下限・上限 */
  STRANGER_TORSO_RATIO_MIN: 0.7,
  STRANGER_TORSO_RATIO_MAX: 1.4,
  /** 【仮】別人判定(b) 腰のずれ上限 = (BASE + PER_MISS × 連続欠損コマ数) × 胴の長さ */
  STRANGER_MAX_DRIFT_BASE: 2.5,
  STRANGER_MAX_DRIFT_PER_MISS: 0.5,
  /** 【仮】別人判定(c) 姿勢の差上限 = min(MAX, BASE + PER_MISS × 連続欠損コマ数) */
  STRANGER_POSE_DIFF_BASE: 0.2,
  STRANGER_POSE_DIFF_PER_MISS: 0.02,
  STRANGER_POSE_DIFF_MAX: 0.35,
  /** 【仮】別人判定(c) 姿勢比較に必要な最小共通点数 */
  STRANGER_MIN_COMMON_JOINTS: 6,
  /** 連続して検出できなかったときに囲み直しを求めるコマ数 */
  MAX_CONSECUTIVE_MISSES: 10,

  // 4.5 データの整理
  /** 【仮】この値未満の visibility の点は null にする */
  MIN_VISIBILITY: 0.5,
  /** 【仮】左右を入れ替えた移動量がそのままのこの倍率未満なら「反転」とみなす */
  FLIP_FIX_COST_RATIO: 0.7,
  /** 【仮】反転がこの秒数以内に元へ戻った区間だけ自動で左右を入れ替えて直す */
  FLIP_FIX_MAX_SEC: 0.2,
  /** 【仮】動画の先頭からこの秒数以内に反転が切り替わった場合、先頭逆転とみなす上限 */
  FLIP_FIX_HEAD_MAX_SEC: 0.5,
  /** 【仮】先頭逆転の直後に安定している必要がある最小秒数 */
  FLIP_FIX_HEAD_STABLE_SEC: 1.0,
  /** 補間する最大の欠け時間（秒）。0.1秒以下の欠けは前後を直線で結んで補う */
  MAX_GAP_INTERPOLATE_SEC: 0.1,
  /** 30fps 時の平滑化ウィンドウ（中央値・平均それぞれ） */
  SMOOTH_WINDOW_30FPS: 5,
  /** 15fps 時の平滑化ウィンドウ（中央値・平均それぞれ） */
  SMOOTH_WINDOW_15FPS: 3,

  // 5.3 真横の条件
  /** 【仮】真横に近いコマとみなす |左肩x - 右肩x| / 胴の長さ の上限 */
  SIDE_VIEW_SHOULDER_TORSO_RATIO_MAX: 0.25,
  /** 【仮】5.12 ⑫ 肩の傾きで、肩の横間隔が胴の長さのこの倍率未満のコマは null */
  SHOULDER_TILT_MIN_WIDTH_RATIO: 0.25,
  /** L(t) の中央値を取る前後ウィンドウ（秒） */
  LEG_LENGTH_WINDOW_SEC: 0.5,

  // 5.9 ターンの検出
  /** 【仮】ターンとして数える最小の脚の傾き最大値（度） */
  TURN_MIN_PEAK_DEG: 5,
  /** 【仮】ターンとして数える最小の長さ（秒） */
  TURN_MIN_DURATION_SEC: 0.4,
  /** 【仮】区間内の null 割合がこの値を超えると測定不可 */
  TURN_MAX_NULL_RATIO: 0.2,

  // 5.10 集計
  /** ③④⑤ の集計に使うターン中央の区間（開始〜終了割合） */
  TURN_MID_START_RATIO: 0.3,
  TURN_MID_END_RATIO: 0.7,
  /** 【仮】ターンの値を出すために必要な最小有効コマ数 */
  TURN_MIN_VALID_FRAMES: 5,

  // 5.11 検出率・品質確認
  /** 【仮】この値未満の検出率では撮り直しを案内する */
  MIN_DETECTION_RATE: 0.7,
  /** 選んだ向きと合わないコマの割合がこの値を超えたら警告する */
  VIEW_MISMATCH_WARN_RATIO: 0.3,
  /** 11章：画面の高さに対する滑走者の最小目安（1/3） */
  MIN_SUBJECT_HEIGHT_RATIO: 1 / 3,

  // 6.3 意味のある差【仮】
  MEANINGFUL_DIFF: {
    "inner-lead": 0.1,
    "outer-extend": 0.06,
    angulation: 8,
    shin: 8,
  },

  // 6.3 今アドバイスに使う指標（config.ts で切り替え可能）
  ADVICE_ENABLED_METRICS: {
    "inner-lead": false,
    "outer-extend": true,
    angulation: true,
    shin: true,
  },

  // 6.4 「今の課題」の初期値（なしのときは1.5倍優先をしない）
  DEFAULT_FOCUS_METRIC: null as
    | "inner-lead"
    | "outer-extend"
    | "angulation"
    | "shin"
    | null,

  // 2章 モデルの型（PC・スマホ共通の既定値）
  VITPOSE_DTYPE: "q4f16" as const,

  // 2章 スマホ用軽量モデルの選定基準【仮】
  MOBILE_DTYPE_MAX_DIFF_RATIO: 0.03,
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
