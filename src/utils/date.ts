/**
 * ISO 8601 文字列または Date を、端末の現地時間での "YYYY-MM-DD" に変換する。
 */
export function toLocalYmd(input: string | Date): string {
  const d = typeof input === "string" ? new Date(input) : input;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * ISO 8601 文字列または Date を、端末の現地時間での "YYYY-MM-DD HH:mm:ss" に変換する。
 */
export function toLocalDateTimeString(input: string | Date): string {
  const d = typeof input === "string" ? new Date(input) : input;
  const ymd = toLocalYmd(d);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${ymd} ${hh}:${mm}:${ss}`;
}
