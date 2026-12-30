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
    const raw = localStorage.getItem(PROGRESS_KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as Partial<Progress>;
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
  } catch {
    return EMPTY;
  }
}

export function writeProgress(progress: Progress, storage?: Pick<Storage, "getItem" | "setItem">) {
  try {
    // Page turns must not replace a list edited since this tab was opened.
    storage ??= localStorage;
    const { readLater } = readListProgress(storage.getItem(PROGRESS_KEY));
    storage.setItem(PROGRESS_KEY, JSON.stringify({ ...progress, readLater }));
  } catch {
    // Private mode can refuse storage.
  }
}
