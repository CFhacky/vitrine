export const WAITING_KEY = "vitrine-waiting-v1";
export type WaitingImport = {
  url: string;
  from: string;
  to: string;
  selected?: string[];
};

export function readWaiting(raw: string | null): WaitingImport[] {
  let rows: unknown;
  try {
    rows = JSON.parse(raw ?? "[]");
  } catch {
    // Restore preflight can surface this message. Never include a URL snippet.
    throw new Error("Could not read the saved import queue.");
  }
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        !row ||
        typeof row.url !== "string" ||
        !/^https?:\/\//i.test(row.url) ||
        typeof row.from !== "string" ||
        typeof row.to !== "string" ||
        (row.selected !== undefined &&
          (!Array.isArray(row.selected) ||
            !row.selected.length ||
            row.selected.length > 500 ||
            row.selected[0] !== row.url ||
            row.selected.some(
              (url: unknown) => typeof url !== "string" || !/^https?:\/\//i.test(url),
            ))),
    )
  )
    throw new Error("Could not read the saved import queue.");
  return rows;
}
export function enqueue(rows: WaitingImport[], job: WaitingImport) {
  if (!/^https?:\/\//i.test(job.url))
    throw new Error("Enter a complete chapter address to queue it.");
  if (rows.some((row) => sameRequest(row, job))) return rows;
  return [...rows, job];
}

export function sameRequest(a: WaitingImport, b: WaitingImport) {
  return (
    a.url === b.url &&
    a.from === b.from &&
    a.to === b.to &&
    JSON.stringify(a.selected) === JSON.stringify(b.selected)
  );
}

// A stale button identifies a request by its complete range, never by index.
export function editWaiting(rows: WaitingImport[], job: WaitingImport, action: "remove" | "first") {
  const index = rows.findIndex((row) => sameRequest(row, job));
  if (index < 0) return rows;
  const rest = rows.filter((_, i) => index !== i);
  return action === "first" ? [rows[index], ...rest] : rest;
}
