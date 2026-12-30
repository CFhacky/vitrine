import { uniqueJsonNames } from "./backup-json.ts";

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
    (raw !== null && !uniqueJsonNames(raw)) ||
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
            new Set(row.selected).size !== row.selected.length ||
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

// The v1 wire format has no row IDs. Preserve the original restored rows,
// including any extension fields. Rank only identical rows and bind actions
// to their count so removing one invalidates stale buttons for its siblings.
export function waitingEntries(rows: WaitingImport[]) {
  const counts = new Map<string, number>();
  const ranked = rows.map((job) => {
    const raw = JSON.stringify(job);
    const rank = (counts.get(raw) ?? 0) + 1;
    counts.set(raw, rank);
    return { job, raw, rank };
  });
  return ranked.map(({ job, raw, rank }) => ({
    job,
    key: rank + "/" + counts.get(raw) + ":" + raw,
  }));
}

// A stale button identifies a request by its complete range, never by index.
export function editWaiting(
  rows: WaitingImport[],
  job: WaitingImport,
  action: "remove" | "first",
  key?: string,
) {
  const index =
    key === undefined
      ? rows.findIndex((row) => sameRequest(row, job))
      : waitingEntries(rows).findIndex((entry) => entry.key === key && sameRequest(entry.job, job));
  if (index < 0) return rows;
  const rest = rows.filter((_, i) => index !== i);
  return action === "first" ? [rows[index], ...rest] : rest;
}
