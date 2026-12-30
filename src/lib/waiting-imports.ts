export const WAITING_KEY = "vitrine-waiting-v1";
export type WaitingImport = { url: string; from: string; to: string };

export function readWaiting(raw: string | null): WaitingImport[] {
  const rows: unknown = JSON.parse(raw ?? "[]");
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.url !== "string" ||
      !/^https?:\/\//i.test(row.url) || typeof row.from !== "string" || typeof row.to !== "string"))
    throw new Error("Could not read the saved import queue.");
  return rows;
}
export function enqueue(rows: WaitingImport[], job: WaitingImport) {
  if (!/^https?:\/\//i.test(job.url)) throw new Error("Enter a complete chapter address to queue it.");
  if (rows.some(row=>row.url===job.url && row.from===job.from && row.to===job.to)) return rows;
  return [...rows, job];
}
