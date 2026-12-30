import type { Crop } from "./page-rotation.ts";
export type ManifestPage = {
  index: number;
  file: string;
  title: string;
  width: number;
  height: number;
  mime: string;
  bytes: number;
  sha256: string;
  sourceUrl: string;
  spread?: {direction:"ltr" | "rtl"; sources:{sha256:string; crop?:Crop; clockwiseDegrees:number}[]};
  generated?: "front" | "back";
  derivative?: { clockwiseDegrees: number; crop?: Crop; originalSha256: string };
};

export type ManifestChapter = {
  number: number | null;
  folder: string;
  sourcePage: string;
  pageCount: number;
  pages: ManifestPage[];
};

export type SeriesManifest = {
  schemaVersion: 1;
  series: string;
  exportedAt: string;
  chapterCount: number;
  pageCount: number;
  chapters: ManifestChapter[];
};

/** Build a deterministic JSON manifest for downstream reading/codex pipelines. */
export function buildSeriesManifest(input: {
  series: string;
  exportedAt?: string;
  preserveOrder?: boolean;
  chapters: ManifestChapter[];
}): SeriesManifest {
  const orderedChapters = input.preserveOrder ? input.chapters : [...input.chapters].sort((a, b) => {
    if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
    if (a.number !== null && b.number === null) return -1;
    if (a.number === null && b.number !== null) return 1;
    return a.folder.localeCompare(b.folder);
  });
  const pageCount = orderedChapters.reduce((sum, ch) => sum + ch.pages.length, 0);
  return {
    schemaVersion: 1,
    series: input.series,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    chapterCount: orderedChapters.length,
    pageCount,
    chapters: orderedChapters.map((ch) => ({
      ...ch,
      pageCount: ch.pages.length,
    })),
  };
}


// Archive copies can leave the machine. The cabinet backup, not the
// publication manifest, is the place for exact source URLs.
export function publicationAddress(raw: string, include = false): string {
  if (!include) return "";
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin + url.pathname
      : "";
  } catch {
    return "";
  }
}
