import {
  buildAdvicePresentation,
  type AdvicePresentation,
} from "../advice/texts";
import {
  summarizeDisplayOnlyMetrics,
  summarizeKneeAngles,
  summarizeTurnDurations,
} from "../analysis/summary";
import type { Session, Side } from "../types";
import { toLocalDateTimeString } from "../utils/date";

export const MAX_COACH_NOTE_LENGTH = 2000;

/**
 * メモは改行を残したまま最大2000字までに収める。
 */
export function sanitizeCoachNote(text: string): string {
  return text.slice(0, MAX_COACH_NOTE_LENGTH);
}

/**
 * 「合っている／合っていない」やメモのみを変更し、
 * 数値（summary/turns/frames）・アドバイス（advice）・作成日時（createdAt）は一切変えない。
 */
export function updateSessionFeedback(
  session: Session,
  patch: { agreed?: boolean | null; coachNote?: string }
): Session {
  return {
    ...session,
    agreed: patch.agreed !== undefined ? patch.agreed : session.agreed,
    coachNote:
      patch.coachNote !== undefined
        ? sanitizeCoachNote(patch.coachNote)
        : session.coachNote,
  };
}

export interface SessionDetailViewModel {
  dateTimeText: string;
  viewLabel: string;
  rangeText: string;
  detectionRateText: string;
  modelText: string;
  advicePres: AdvicePresentation;
  hasKeyframeImage: boolean;
  hasShoulderTiltData: boolean;
  turnDurationSummary: Record<Side, { value: number | null; turns: number }>;
  kneeSummary: Record<Side, { value: number | null; turns: number }>;
  displayOnly: ReturnType<typeof summarizeDisplayOnlyMetrics>;
}

/**
 * 保存済み Session から詳細画面の表示モデルを組み立てる純粋関数。
 * keyframeImage や肩の傾き（shoulderTilt）がない古い記録でも安全に開ける。
 * アドバイスは保存された s.advice をそのまま使い、選び直さない。
 */
export function buildSessionDetailViewModel(
  session: Session
): SessionDetailViewModel {
  const viewLabel =
    session.view === "side"
      ? `真横（${session.direction === "toLeft" ? "左へ" : "右へ"}）`
      : session.view === "front"
        ? "正面"
        : "後ろ";

  const dateTimeText = toLocalDateTimeString(session.createdAt);
  const startSec = session.range?.startSec ?? 0;
  const endSec = session.range?.endSec ?? 0;
  const rangeText = `${startSec.toFixed(1)}〜${endSec.toFixed(1)}秒`;
  const detectionRateText = `${(session.detectionRate * 100).toFixed(1)}%`;
  const modelText = `${session.modelId}（${session.dtype}）`;

  const turns = Array.isArray(session.turns) ? session.turns : [];
  const advicePres = buildAdvicePresentation({
    advice: session.advice,
    technique: session.technique,
    view: session.view,
    summary: session.summary,
    detectionRate: session.detectionRate,
  });

  const hasShoulderTiltData = turns.some(
    (t) => t.shoulderTilt !== undefined && Number.isFinite(t.shoulderTilt)
  );

  return {
    dateTimeText,
    viewLabel,
    rangeText,
    detectionRateText,
    modelText,
    advicePres,
    hasKeyframeImage:
      typeof session.keyframeImage === "string" &&
      session.keyframeImage.length > 0,
    hasShoulderTiltData,
    turnDurationSummary: summarizeTurnDurations(turns),
    kneeSummary: summarizeKneeAngles(turns),
    displayOnly: summarizeDisplayOnlyMetrics(turns),
  };
}
