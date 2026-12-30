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

function accumulated(saved: string[], next: string[]) {
  if (saved === next || (saved.length <= next.length && saved.every((id, i) => next[i] === id))) {
    return next;
  }
  return [...new Set([...saved, ...next])];
}

// Apply only this reader’s edits. An unchanged bookmark must not undo a peer removal.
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
    seen: accumulated(latest.seen, next.seen),
    exported: accumulated(latest.exported, next.exported),
    history:
      visit && visit !== before.history[0]
        ? [visit, ...latest.history.filter((id) => id !== visit)].slice(0, 60)
        : latest.history,
    fit: next.fit === before.fit ? latest.fit : next.fit,
    rtl: next.rtl === before.rtl ? latest.rtl : next.rtl,
  };
}

// Another tab can clear the entire record. Carry only local changes into
// the empty record, including any visits pending after a refused write.
function afterReset(before: Progress, next: Progress): Progress {
  const added = (prior: string[], current: string[]) => {
    const old = new Set(prior);
    return current.filter(id => !old.has(id));
  };
  const changes = mergeProgress(before, next, EMPTY);
  const history = [...new Set([...changes.history, ...added(before.history, next.history)])].slice(0, 60);
  return {
    ...changes,
    history,
    seen: [...new Set([...added(before.seen, next.seen), ...history])],
    exported: added(before.exported, next.exported),
  };
}

type ProgressStorage = Pick<Storage, "getItem" | "setItem">;

export function writeProgress(progress: Progress, storage?: ProgressStorage) {
  createProgressWriter(EMPTY, storage)(progress);
}

export function createProgressWriter(
  initial: Progress,
  storage?: ProgressStorage,
  onChange?: (saved: boolean) => void,
) {
  // A failed write changes the in-memory view only. Retry its edits against
  // the last successful baseline, even if a different tab has since saved.
  let baseline = initial;
  let pending = false;
  let snapshot: string | undefined;
  let savedList: ReturnType<typeof readListProgress>["readLater"];
  return (next: Progress): Progress => {
    try {
      const target = storage ?? localStorage;
      const raw = target.getItem(PROGRESS_KEY);
      // Page turns commonly revisit a large unchanged progress record.
      // Compare the actual bytes every time, parsing and merging only when
      // the stored value is new to this writer. Never cache a refused write.
      const unchanged = snapshot === raw;
      const data = unchanged ? { ...baseline, readLater: savedList } : readListProgress(raw);
      const merged = raw
        ? mergeProgress(
            baseline,
            next,
            unchanged ? baseline : decodeProgress(data as Partial<Progress>),
          )
        : baseline === EMPTY ? next : afterReset(baseline, next);
      const serialized = JSON.stringify({ ...data, ...merged, readLater: data.readLater });
      target.setItem(PROGRESS_KEY, serialized);
      baseline = merged;
      snapshot = serialized;
      savedList = data.readLater;
    } catch {
      if (!pending) onChange?.(false);
      pending = true;
      return next;
    }
    if (pending) onChange?.(true);
    pending = false;
    return baseline;
  };
}
