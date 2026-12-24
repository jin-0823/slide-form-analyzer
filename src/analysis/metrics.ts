import { CONFIG } from "../config";
import type {
  BodyLandmarks,
  CaptureSettings,
  Direction,
  FrameMetrics,
  Point2D,
  PoseFrame,
  RollRef,
  Side,
  ViewType,
} from "../types";
import { median } from "./smooth";

const RAD_TO_DEG = 180 / Math.PI;

/**
 * 2点間のユークリッド距離（ピクセル）
 */
export function dist2D(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * 2点の中点
 */
export function midpoint2D(a: Point2D, b: Point2D): Point2D {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * 5.1 view の符号：後ろからなら +1、正面からなら -1
 */
export function getViewSign(view: ViewType): 1 | -1 {
  return view === "front" ? -1 : 1;
}

/**
 * 5.3 dir の符号：画面の右へ進むなら +1、左へ進むなら -1
 */
export function getDirectionSign(direction: Direction): 1 | -1 {
  return direction === "toRight" ? 1 : -1;
}

/**
 * 5.1 線の傾き tilt(下の点, 上の点) = atan2(上x - 下x, 下y - 上y) を度に直した値。
 * 真上が 0 度、画面の右への傾きが正。
 */
export function tiltDeg(bottom: Point2D, top: Point2D): number {
  return Math.atan2(top.x - bottom.x, bottom.y - top.y) * RAD_TO_DEG;
}

/**
 * 5.3 ① 足の前後差 = (右足首x - 左足首x) * dir / L(t)
 * 正なら右足が前。
 */
export function calcFootGap(
  rightAnkleX: number,
  leftAnkleX: number,
  legLength: number,
  direction: Direction
): number | null {
  if (legLength <= 0) return null;
  const dir = getDirectionSign(direction);
  return ((rightAnkleX - leftAnkleX) * dir) / legLength;
}

/**
 * 5.3 ① 内足の出方 = 右ターンなら（足の前後差）、左ターンなら -（足の前後差）
 */
export function calcInnerLead(footGapValue: number, turnSide: Side): number {
  return turnSide === "right" ? footGapValue : -footGapValue;
}

/**
 * 5.3 真横に近いコマの判定：|左肩x - 右肩x| / 胴の長さ <= 0.25【仮】
 * 胴の長さは、肩の中点から腰の中点までの距離。
 */
export function isSideViewAligned(landmarks: BodyLandmarks): boolean {
  const { leftShoulder, rightShoulder, leftHip, rightHip } = landmarks;
  if (!leftShoulder || !rightShoulder || !leftHip || !rightHip) {
    return false;
  }
  const shoulderMid = midpoint2D(leftShoulder, rightShoulder);
  const hipMid = midpoint2D(leftHip, rightHip);
  const torsoLength = dist2D(shoulderMid, hipMid);
  if (torsoLength <= 0) return false;
  const shoulderDx = Math.abs(leftShoulder.x - rightShoulder.x);
  return shoulderDx / torsoLength <= CONFIG.SIDE_VIEW_SHOULDER_TORSO_RATIO_MAX;
}

/**
 * 5.4 ② 膝の角度（度）：腰・膝・足首の3点が作る膝の内側の角度。伸ばすと180度に近づく。
 */
export function calcKneeAngleDeg(
  hip: Point2D,
  knee: Point2D,
  ankle: Point2D
): number | null {
  const v1x = hip.x - knee.x;
  const v1y = hip.y - knee.y;
  const v2x = ankle.x - knee.x;
  const v2y = ankle.y - knee.y;
  const len1 = Math.hypot(v1x, v1y);
  const len2 = Math.hypot(v2x, v2y);
  if (len1 <= 0 || len2 <= 0) return null;
  const cosVal = Math.max(
    -1,
    Math.min(1, (v1x * v2x + v1y * v2y) / (len1 * len2))
  );
  return Math.acos(cosVal) * RAD_TO_DEG;
}

/**
 * 5.5 ③ 外足の伸び = 外足の（腰〜足首の直線距離） / 内足の（腰〜足首の直線距離）
 */
export function calcOuterExtend(
  outerHipAnkleDist: number,
  innerHipAnkleDist: number
): number | null {
  if (innerHipAnkleDist <= 0 || outerHipAnkleDist <= 0) return null;
  return outerHipAnkleDist / innerHipAnkleDist;
}

/**
 * 5.6 ④ くの字の角度 = 符号(脚) * (脚 - 上体)
 */
export function calcAngulationDeg(
  legTiltSigned: number,
  torsoTiltSigned: number,
  overrideSign?: 1 | -1
): number | null {
  const sign = overrideSign ?? Math.sign(legTiltSigned);
  if (sign === 0) return null;
  return sign * (legTiltSigned - torsoTiltSigned);
}

/**
 * 5.7 ⑤ すねの角度差 = 符号(脚) * (外足のすね - 内足のすね)
 * 右ターン（符号+1、外足=左、内足=右）、左ターン（符号-1、外足=右、内足=左）
 */
export function calcShinAngleDiffDeg(
  turnSide: Side,
  leftShinSigned: number,
  rightShinSigned: number
): number {
  const sign = turnSide === "right" ? 1 : -1;
  const outerShin = turnSide === "right" ? leftShinSigned : rightShinSigned;
  const innerShin = turnSide === "right" ? rightShinSigned : leftShinSigned;
  return sign * (outerShin - innerShin);
}

/**
 * 5.8 ⑥ 脚の傾き = (tilt(足首の中点, 腰の中点) - ρ) * view
 */
export function calcLegLeanDeg(
  rawLegTiltDeg: number,
  rollDeg: number,
  view: ViewType
): number {
  return (rawLegTiltDeg - rollDeg) * getViewSign(view);
}

/**
 * 5.8 複数の時刻で指定されたカメラの傾き ρ を時刻 t で直線補間する。
 * 空なら 0 を返す。
 */
export function interpolateRollDeg(t: number, rollRefs: RollRef[]): number {
  if (rollRefs.length === 0) return 0;
  if (rollRefs.length === 1) return rollRefs[0].deg;

  const sorted = [...rollRefs].sort((a, b) => a.t - b.t);
  if (t <= sorted[0].t) return sorted[0].deg;
  if (t >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1].deg;

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (t >= a.t && t <= b.t) {
      if (Math.abs(b.t - a.t) < 1e-9) return a.deg;
      const ratio = (t - a.t) / (b.t - a.t);
      return a.deg + (b.deg - a.deg) * ratio;
    }
  }
  return sorted[sorted.length - 1].deg;
}

/**
 * 5.3 L(t) = その時刻の前後 0.5 秒での（腰〜膝 + 膝〜足首）の中央値。左右のうち長いほう。
 */
export function computeLegLengthSeries(
  frames: PoseFrame[],
  windowSec: number = CONFIG.LEG_LENGTH_WINDOW_SEC
): (number | null)[] {
  const leftRaw: (number | null)[] = frames.map((f) => {
    const lm = f.landmarks;
    if (!lm?.leftHip || !lm.leftKnee || !lm.leftAnkle) return null;
    return dist2D(lm.leftHip, lm.leftKnee) + dist2D(lm.leftKnee, lm.leftAnkle);
  });

  const rightRaw: (number | null)[] = frames.map((f) => {
    const lm = f.landmarks;
    if (!lm?.rightHip || !lm.rightKnee || !lm.rightAnkle) return null;
    return (
      dist2D(lm.rightHip, lm.rightKnee) + dist2D(lm.rightKnee, lm.rightAnkle)
    );
  });

  return frames.map((f, idx) => {
    const t = f.t;
    const lVals: number[] = [];
    const rVals: number[] = [];
    for (let j = 0; j < frames.length; j++) {
      if (Math.abs(frames[j].t - t) <= windowSec + 1e-9) {
        if (leftRaw[j] !== null) lVals.push(leftRaw[j]!);
        if (rightRaw[j] !== null) rVals.push(rightRaw[j]!);
      }
    }
    const lMed = median(lVals);
    const rMed = median(rVals);
    if (lMed !== null && rMed !== null) return Math.max(lMed, rMed);
    if (lMed !== null) return lMed;
    if (rMed !== null) return rMed;
    // 前後窓がすべて欠けていても現在フレーム自体は上のループに含まれるので null
    void idx;
    return null;
  });
}

/**
 * 1コマの骨格から正面・後ろ向けの指標（③④⑤）を、指定したターンの向き（side）で計算する。
 */
export function calcFrontBackMetricsForSide(
  landmarks: BodyLandmarks,
  view: ViewType,
  turnSide: Side
): {
  outerExtend: number | null;
  angulation: number | null;
  shin: number | null;
} {
  const viewSign = getViewSign(view);
  const turnSign: 1 | -1 = turnSide === "right" ? 1 : -1;

  // ③ 外足の伸び（右ターンの外足は左、左ターンの外足は右）
  let outerExtend: number | null = null;
  if (
    landmarks.leftHip &&
    landmarks.leftAnkle &&
    landmarks.rightHip &&
    landmarks.rightAnkle
  ) {
    const leftDist = dist2D(landmarks.leftHip, landmarks.leftAnkle);
    const rightDist = dist2D(landmarks.rightHip, landmarks.rightAnkle);
    const outerDist = turnSide === "right" ? leftDist : rightDist;
    const innerDist = turnSide === "right" ? rightDist : leftDist;
    outerExtend = calcOuterExtend(outerDist, innerDist);
  }

  // ④ くの字の角度
  let angulation: number | null = null;
  if (
    landmarks.leftShoulder &&
    landmarks.rightShoulder &&
    landmarks.leftHip &&
    landmarks.rightHip &&
    landmarks.leftAnkle &&
    landmarks.rightAnkle
  ) {
    const shoulderMid = midpoint2D(
      landmarks.leftShoulder,
      landmarks.rightShoulder
    );
    const hipMid = midpoint2D(landmarks.leftHip, landmarks.rightHip);
    const ankleMid = midpoint2D(landmarks.leftAnkle, landmarks.rightAnkle);
    const legSigned = tiltDeg(ankleMid, hipMid) * viewSign;
    const torsoSigned = tiltDeg(hipMid, shoulderMid) * viewSign;
    angulation = calcAngulationDeg(legSigned, torsoSigned, turnSign);
  }

  // ⑤ すねの角度差
  let shin: number | null = null;
  if (
    landmarks.leftKnee &&
    landmarks.leftAnkle &&
    landmarks.rightKnee &&
    landmarks.rightAnkle
  ) {
    const leftShin = tiltDeg(landmarks.leftAnkle, landmarks.leftKnee) * viewSign;
    const rightShin =
      tiltDeg(landmarks.rightAnkle, landmarks.rightKnee) * viewSign;
    shin = calcShinAngleDiffDeg(turnSide, leftShin, rightShin);
  }

  return { outerExtend, angulation, shin };
}

/**
 * 5.12 ⑧ 腰に対する足のずれ（真横）
 * 腰の前後差 = (右腰x - 左腰x) * dir / L(t)
 * 内腰の出方 = 右ターンなら（腰の前後差）、左ターンなら -（腰の前後差）
 * 腰に対する足のずれ = 内足の出方 - 内腰の出方
 */
export function calcHipGap(
  rightHipX: number,
  leftHipX: number,
  legLength: number,
  direction: Direction
): number | null {
  if (legLength <= 0) return null;
  const dir = getDirectionSign(direction);
  return ((rightHipX - leftHipX) * dir) / legLength;
}

export function calcFootVsHipOffset(
  innerLead: number,
  innerHipLead: number
): number {
  return innerLead - innerHipLead;
}

/**
 * 5.12 ⑨ 左右の膝の差（真横） = 外足の膝の角度 - 内足の膝の角度
 */
export function calcKneeDiffDeg(
  outerKneeDeg: number,
  innerKneeDeg: number
): number {
  return outerKneeDeg - innerKneeDeg;
}

/**
 * 5.12 ⑩ 前後の位置（真横）
 * ((腰の中点x - 足首の中点x) * dir * cosθ + (腰の中点y - 足首の中点y) * sinθ) / L(t)
 * θ = 画面の中で、進む方向に向かって斜面が下がる角度（度）。水平なら 0。
 */
export function calcForeAftPosition(
  hipMid: Point2D,
  ankleMid: Point2D,
  legLength: number,
  direction: Direction,
  slopeDeg: number
): number | null {
  if (legLength <= 0) return null;
  const dir = getDirectionSign(direction);
  const rad = (slopeDeg * Math.PI) / 180;
  const dx = (hipMid.x - ankleMid.x) * dir;
  const dy = hipMid.y - ankleMid.y;
  return (dx * Math.cos(rad) + dy * Math.sin(rad)) / legLength;
}

/**
 * 5.12 ⑪ リズムのばらつき（正面・後ろ） = ターンの長さの標準偏差 / 平均
 * 標準偏差は個数 n で割る。4ターン以上のときだけ出し、4ターン未満は null。
 */
export function calcRhythmCV(turnDurations: number[]): number | null {
  if (turnDurations.length < 4) return null;
  const n = turnDurations.length;
  const mean = turnDurations.reduce((a, b) => a + b, 0) / n;
  if (mean <= 0) return null;
  const variance =
    turnDurations.reduce((acc, d) => acc + (d - mean) ** 2, 0) / n;
  return Math.sqrt(variance) / mean;
}

/**
 * 5.12 ⑫ 肩の傾き（正面・後ろ・表示のみ）
 * 内側の肩 = 左ターンなら左肩、右ターンなら右肩。
 * 肩の傾き = atan2(内側の肩y - 外側の肩y, |内側の肩x - 外側の肩x|)（度。画像のyは下向き）
 * 正なら内側（山側）の肩が下がっている。0に近いほど水平。
 * 肩の横の間隔が胴の長さの 0.25 倍未満のコマは null。
 * カメラの傾き ρ が指定されていれば、画像の向きに合わせて補正する。
 */
export function calcShoulderTiltDeg(
  landmarks: BodyLandmarks,
  turnSide: Side,
  rollDeg = 0
): number | null {
  const { leftShoulder, rightShoulder, leftHip, rightHip } = landmarks;
  if (!leftShoulder || !rightShoulder || !leftHip || !rightHip) {
    return null;
  }
  const shoulderMid = midpoint2D(leftShoulder, rightShoulder);
  const hipMid = midpoint2D(leftHip, rightHip);
  const torsoLength = dist2D(shoulderMid, hipMid);
  if (torsoLength <= 0) return null;

  const inner = turnSide === "left" ? leftShoulder : rightShoulder;
  const outer = turnSide === "left" ? rightShoulder : leftShoulder;
  const dxAbs = Math.abs(inner.x - outer.x);
  if (dxAbs < torsoLength * CONFIG.SHOULDER_TILT_MIN_WIDTH_RATIO) {
    return null;
  }

  const rawDeg = Math.atan2(inner.y - outer.y, dxAbs) * RAD_TO_DEG;
  // 画像が時計回りに +ρ 傾くと、画面の右側にある点ほど下に下がる（+y）。
  // 内側の肩が画面の右側にあれば rawDeg は +ρ 増え、左側にあれば -ρ 増えるため、それを差し引く。
  const xSign = inner.x >= outer.x ? 1 : -1;
  return rawDeg - xSign * rollDeg;
}

/**
 * 5章の全指標をフレームごとに計算する。
 */
export function computeAllFrameMetrics(
  frames: PoseFrame[],
  settings: CaptureSettings,
  rollRefs: RollRef[] = [],
  slopeDeg: number | null = null
): FrameMetrics[] {
  const isSide = settings.view === "side";
  const direction: Direction = settings.direction ?? "toRight";
  const legLengths = isSide ? computeLegLengthSeries(frames) : [];
  // 追い撮りでは常に参考値として ρ = 0（設計書 5.8）
  const effectiveRollRefs = settings.capture === "follow" ? [] : rollRefs;

  return frames.map((frame, i) => {
    const lm = frame.landmarks;
    const base: FrameMetrics = {
      t: frame.t,
      footGap: null,
      hipGap: null,
      foreAft: null,
      kneeLeft: null,
      kneeRight: null,
      legLean: null,
      outerExtend: null,
      angulation: null,
      shin: null,
      shoulderTilt: null,
    };

    if (!lm) return base;

    if (isSide) {
      const aligned = isSideViewAligned(lm);
      base.isSideAligned = aligned;
      if (!aligned) {
        return base;
      }

      // ① 足の前後差
      const legLen = legLengths[i];
      if (lm.rightAnkle && lm.leftAnkle && legLen !== null) {
        base.footGap = calcFootGap(
          lm.rightAnkle.x,
          lm.leftAnkle.x,
          legLen,
          direction
        );
      }

      // ⑧ 腰の前後差（表示のみ）
      if (lm.rightHip && lm.leftHip && legLen !== null) {
        base.hipGap = calcHipGap(lm.rightHip.x, lm.leftHip.x, legLen, direction);
      }

      // ⑩ 前後の位置（表示のみ・θ指定時のみ）
      if (
        slopeDeg !== null &&
        lm.leftHip &&
        lm.rightHip &&
        lm.leftAnkle &&
        lm.rightAnkle &&
        legLen !== null
      ) {
        const hipMid = midpoint2D(lm.leftHip, lm.rightHip);
        const ankleMid = midpoint2D(lm.leftAnkle, lm.rightAnkle);
        base.foreAft = calcForeAftPosition(
          hipMid,
          ankleMid,
          legLen,
          direction,
          slopeDeg
        );
      }

      // ② 膝の角度（左右別）
      if (lm.leftHip && lm.leftKnee && lm.leftAnkle) {
        base.kneeLeft = calcKneeAngleDeg(
          lm.leftHip,
          lm.leftKnee,
          lm.leftAnkle
        );
      }
      if (lm.rightHip && lm.rightKnee && lm.rightAnkle) {
        base.kneeRight = calcKneeAngleDeg(
          lm.rightHip,
          lm.rightKnee,
          lm.rightAnkle
        );
      }

      return base;
    }

    // 正面・後ろ（③〜⑥）
    const rollDeg = interpolateRollDeg(frame.t, effectiveRollRefs);

    if (lm.leftHip && lm.rightHip && lm.leftAnkle && lm.rightAnkle) {
      const hipMid = midpoint2D(lm.leftHip, lm.rightHip);
      const ankleMid = midpoint2D(lm.leftAnkle, lm.rightAnkle);
      const rawLegTilt = tiltDeg(ankleMid, hipMid);
      base.legLean = calcLegLeanDeg(rawLegTilt, rollDeg, settings.view);
    }

    if (base.legLean !== null && base.legLean !== 0) {
      const inferredSide: Side = base.legLean > 0 ? "right" : "left";
      const fb = calcFrontBackMetricsForSide(lm, settings.view, inferredSide);
      base.outerExtend = fb.outerExtend;
      base.angulation = fb.angulation;
      base.shin = fb.shin;
      base.shoulderTilt = calcShoulderTiltDeg(lm, inferredSide, rollDeg);
    }

    return base;
  });
}
