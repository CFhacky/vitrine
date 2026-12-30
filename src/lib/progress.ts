import { readListProgress } from "./read-later.ts";
export type Progress = {
  seen: string[];
  page: Record<string, string>;
  history: string[];
  fit: "width" | "height" | "page";
  rtl: boolean;
  bookmarks: string[];
  exported: string[];
};

export const PROGRESS_KEY = "vitrine-progress";

const EMPTY: Progress = {
  seen: [],
  page: {},
  history: [],
  fit: "page",
  rtl: true,
  bookmarks: [],
  exported: [],
};

export function readProgress(): Progress {
  try {
    return decodeProgress(JSON.parse(localStorage.getItem(PROGRESS_KEY) ?? "{}"));
  } catch {
    return EMPTY;
  }
}

function decodeProgress(parsed: Partial<Progress>): Progress {
  return {
    ...EMPTY,
    ...parsed,
    seen: Array.isArray(parsed.seen) ? parsed.seen : [],
    page: parsed.page && typeof parsed.page === "object" ? parsed.page : {},
    history: Array.isArray(parsed.history) ? parsed.history : [],
    bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
    exported: Array.isArray(parsed.exported) ? parsed.exported : [],
    fit: parsed.fit === "width" || parsed.fit === "height" ? parsed.fit : "page",
    rtl: parsed.rtl !== false,
  };
}

// Apply only this reader's edits to the snapshot currently on disk. In
// particular, an unchanged bookmark must not resurrect another tab's removal.
function mergeProgress(before: Progress, next: Progress, latest: Progress): Progress {
  const page = { ...latest.page };
  for (const [chapter, id] of Object.entries(next.page)) {
    if (before.page[chapter] !== id) page[chapter] = id;
  }
  const bookmarks = new Set(latest.bookmarks);
  if (before.bookmarks !== next.bookmarks) {
    const old = new Set(before.bookmarks);
    const updated = new Set(next.bookmarks);
    for (const id of old) if (!updated.has(id)) bookmarks.delete(id);
    for (const id of updated) if (!old.has(id)) bookmarks.add(id);
  }
  const visit = next.history[0];
  return {
    ...latest,
    page,
    bookmarks: [...bookmarks],
    seen: [...new Set([...latest.seen, ...next.seen])],
    exported: [...new Set([...latest.exported, ...next.exported])],
    history:
      visit && visit !== before.history[0]
        ? [visit, ...latest.history.filter((id) => id !== visit)].slice(0, 60)
        : latest.history,
    fit: next.fit === before.fit ? latest.fit : next.fit,
    rtl: next.rtl === before.rtl ? latest.rtl : next.rtl,
  };
}

type ProgressStorage = Pick<Storage, "getItem" | "setItem">;

export function writeProgress(progress: Progress, storage?: ProgressStorage) {
  createProgressWriter(EMPTY, storage)(progress);
}

export function createProgressWriter(initial: Progress, storage?: ProgressStorage) {
  // A failed write changes the in-memory view only. Retry its edits against
  // the last successful baseline, even if a different tab has since saved.
  let baseline = initial;
  return (next: Progress): Progress => {
    try {
      const target = storage ?? localStorage;
      const raw = target.getItem(PROGRESS_KEY);
      const data = readListProgress(raw);
      const merged = raw ? mergeProgress(baseline, next, decodeProgress(data as Partial<Progress>)) : next;
      target.setItem(
        PROGRESS_KEY,
        JSON.stringify({ ...data, ...merged, readLater: data.readLater }),
      );
      baseline = merged;
      return merged;
    } catch {
      return next;
    }
  };
}
