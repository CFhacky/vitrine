export type Progress = {
  seen: string[];
  page: Record<string, string>;
  history: string[];
  fit: "width" | "height" | "page";
  rtl: boolean;
  bookmarks: string[];
  exported: string[];
};

const KEY = "vitrine-progress";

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
    const raw = localStorage.getItem(KEY);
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

export function writeProgress(progress: Progress) {
  try {
    localStorage.setItem(KEY, JSON.stringify(progress));
  } catch {
    // Private mode can refuse storage.
  }
}
