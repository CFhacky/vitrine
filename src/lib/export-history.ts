export const EXPORT_HISTORY_KEY = "vitrine-export-history-v1";
export const EXPORT_LIMIT = 50;
const formats = ["PDF", "PDF ZIP", "CBZ", "ZIP", "ZIP64", "Folder"] as const;
export type ExportEntry = {
  title: string;
  format: (typeof formats)[number];
  count: number;
  outcome: "requested" | "written";
  time: number;
};

export function readExports(raw: string | null): ExportEntry[] {
  if (raw === null) return [];
  const entries: ExportEntry[] = JSON.parse(raw);
  if (
    !Array.isArray(entries) ||
    entries.length > EXPORT_LIMIT ||
    entries.some(
      (entry) =>
        !entry ||
        typeof entry !== "object" ||
        Object.keys(entry).length !== 5 ||
        typeof entry.title !== "string" ||
        !entry.title.trim() ||
        entry.title.length > 140 ||
        !formats.includes(entry.format) ||
        !Number.isSafeInteger(entry.count) ||
        entry.count < 1 ||
        !Number.isSafeInteger(entry.time) ||
        !Number.isFinite(new Date(entry.time).getTime()) ||
        (entry.outcome !== "requested" && entry.outcome !== "written") ||
        (entry.outcome === "written" && !["PDF", "ZIP64", "Folder"].includes(entry.format)) ||
        (entry.outcome === "requested" && ["ZIP64", "Folder"].includes(entry.format)),
    )
  )
    throw Error("Invalid export history.");
  return entries;
}

export function addExport(raw: string | null, entry: ExportEntry) {
  const title =
    entry.title
      .replace(/(?:https?|archive|file):\/\/\S+/gi, "[source]")
      .trim()
      .slice(0, 140) || "Untitled";
  const next = JSON.stringify([{ ...entry, title }, ...readExports(raw)].slice(0, EXPORT_LIMIT));
  readExports(next);
  return next;
}
