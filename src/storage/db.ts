import { openDB, type IDBPDatabase } from "idb";
import { dedupeSessionsByVideo } from "../advice/rules";
import type { Advice, MetricId, Session, Stage2Result } from "../types";

const DB_NAME = "slide-form-analyzer-db";
const DB_VERSION = 1;
const STORE_SESSIONS = "sessions";

interface AnalyzerDB {
  sessions: {
    key: string;
    value: Session;
    indexes: { "by-createdAt": string };
  };
}

let dbPromise: Promise<IDBPDatabase<AnalyzerDB>> | null = null;

function getDb(): Promise<IDBPDatabase<AnalyzerDB>> {
  if (!dbPromise) {
    dbPromise = openDB<AnalyzerDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
          const store = db.createObjectStore(STORE_SESSIONS, { keyPath: "id" });
          store.createIndex("by-createdAt", "createdAt");
        }
      },
    });
  }
  return dbPromise;
}

/**
 * 分析結果（Stage2Result）から保存用の Session レコードを組み立てる純粋関数。
 * dtype は実際に読み込んだ r.dtype をそのまま保存する。
 */
export function buildSessionFromResult(params: {
  result: Stage2Result;
  createdAt: string;
  advice: Advice;
  agreed: boolean | null;
  coachNote: string;
  keyframeImage?: string;
}): Session {
  const { result: r, createdAt, advice, agreed, coachNote, keyframeImage } =
    params;
  const modelId =
    r.modelVariant === "vitpose"
      ? "onnx-community/vitpose-base-simple"
      : `mediapipe-${r.modelVariant}`;
  const session: Session = {
    id: r.sessionId,
    schemaVersion: 1,
    createdAt,
    sport: r.settings.sport,
    technique: r.settings.technique,
    capture: r.settings.capture,
    view: r.settings.view,
    direction: r.settings.direction,
    modelId,
    dtype: r.dtype,
    mode: r.mode ?? "fast",
    videoName: r.videoName,
    videoSize: r.videoSize,
    range: r.range,
    fps: r.fps,
    detectionRate: r.detectionRate,
    rollRefs: r.rollRefs,
    frames: r.frameMetrics,
    turns: r.turns,
    summary: r.summary,
    advice,
    agreed,
    coachNote,
  };
  if (keyframeImage) {
    session.keyframeImage = keyframeImage;
  }
  return session;
}

export async function saveSession(session: Session): Promise<void> {
  const db = await getDb();
  await db.put(STORE_SESSIONS, session);
}

export async function getAllSessions(): Promise<Session[]> {
  const db = await getDb();
  const list = await db.getAll(STORE_SESSIONS);
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getSessionById(id: string): Promise<Session | undefined> {
  const db = await getDb();
  return db.get(STORE_SESSIONS, id);
}

export async function deleteSessionById(id: string): Promise<void> {
  const db = await getDb();
  await db.delete(STORE_SESSIONS, id);
}

export interface AgreementStat {
  metric: MetricId;
  total: number;
  agreedCount: number;
  rate: number;
}

/**
 * 6.6 10件たまったら、IDごとに「合っている」の割合を一覧で見られるようにする。
 * 6.2 同じ動画なら一番新しい回答だけを数える。
 */
export function computeAgreementStats(sessions: Session[]): {
  totalReviewed: number;
  stats: AgreementStat[];
} {
  const reviewed = dedupeSessionsByVideo(
    sessions.filter((s) => s.advice.kind === "fix" && s.agreed !== null)
  );
  const byMetric = new Map<MetricId, { total: number; agreed: number }>();

  for (const s of reviewed) {
    if (s.advice.kind !== "fix") continue;
    const cur = byMetric.get(s.advice.metric) ?? { total: 0, agreed: 0 };
    cur.total++;
    if (s.agreed === true) cur.agreed++;
    byMetric.set(s.advice.metric, cur);
  }

  const order: MetricId[] = ["inner-lead", "outer-extend", "angulation", "shin"];
  const stats: AgreementStat[] = [];
  for (const metric of order) {
    const entry = byMetric.get(metric);
    if (!entry || entry.total === 0) continue;
    stats.push({
      metric,
      total: entry.total,
      agreedCount: entry.agreed,
      rate: entry.agreed / entry.total,
    });
  }

  return { totalReviewed: reviewed.length, stats };
}

/**
 * 7章 比較画面用：同じ条件（種目・練習内容・撮り方・向き・モデル・dtype）の記録を抽出する。
 */
export function findComparableSessions(
  sessions: Session[],
  base: Session
): Session[] {
  return sessions.filter(
    (s) =>
      s.id !== base.id &&
      s.sport === base.sport &&
      s.technique === base.technique &&
      s.capture === base.capture &&
      s.view === base.view &&
      s.modelId === base.modelId &&
      s.dtype === base.dtype &&
      (s.mode ?? "fast") === (base.mode ?? "fast")
  );
}

/**
 * 8章 全記録を JSON 文字列として書き出す。
 */
export function exportSessionsToJson(sessions: Session[]): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      sessions,
    },
    null,
    2
  );
}

/**
 * 書き出した JSON 文字列を検証して Session 配列として読み込む。
 */
export function parseImportedSessions(jsonText: string): Session[] {
  const parsed = JSON.parse(jsonText) as unknown;
  let arr: unknown[];
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { sessions?: unknown }).sessions)
  ) {
    arr = (parsed as { sessions: unknown[] }).sessions;
  } else {
    throw new Error("記録データの形式が正しくありません");
  }

  const valid: Session[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const s = item as Partial<Session>;
    if (
      typeof s.id === "string" &&
      s.id.length > 0 &&
      typeof s.createdAt === "string" &&
      typeof s.videoName === "string" &&
      s.summary &&
      s.advice
    ) {
      valid.push(s as Session);
    }
  }
  return valid;
}

/**
 * 既存の記録を消さず、同じ id を重複させずに追加分だけ抽出する純粋関数。
 */
export function mergeImportedSessions(
  existing: Session[],
  incoming: Session[]
): { toAdd: Session[]; skipped: number } {
  const seenIds = new Set(existing.map((s) => s.id));
  const toAdd: Session[] = [];
  let skipped = 0;

  for (const s of incoming) {
    if (seenIds.has(s.id)) {
      skipped++;
      continue;
    }
    seenIds.add(s.id);
    toAdd.push(s);
  }
  return { toAdd, skipped };
}

/**
 * JSON から読み込んだ記録を、既存記録を消さずに IndexedDB へマージ保存する。
 */
export async function importSessionsMerge(
  incoming: Session[]
): Promise<{ added: number; skipped: number }> {
  const existing = await getAllSessions();
  const { toAdd, skipped } = mergeImportedSessions(existing, incoming);
  const db = await getDb();
  const tx = db.transaction(STORE_SESSIONS, "readwrite");
  for (const s of toAdd) {
    await tx.store.put(s);
  }
  await tx.done;
  return { added: toAdd.length, skipped };
}
