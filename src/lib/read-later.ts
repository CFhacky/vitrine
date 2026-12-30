import type { Chapter, Series } from "./library.ts";

export type ReadingSlot = { anchor: string; shelf: string; series: string; chapter: string };

export function validReadingList(value: unknown): value is ReadingSlot[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        row &&
        ["anchor", "shelf", "series", "chapter"].every(
          (field) => typeof row[field] === "string" && row[field].trim(),
        ),
    ) &&
    new Set(value.map((row) => row.anchor)).size === value.length
  );
}

export function readingSlot(series: Series, chapter: Chapter): ReadingSlot {
  return {
    anchor: chapter.pieces[0].id,
    shelf: series.shelfId,
    series: series.name,
    chapter: chapter.label,
  };
}

// Stable page IDs survive chapter title changes and previous joins. A lost
// anchor stays unresolved. Never silently open another similar-looking edition.
export function readingListRows(
  entries: ReadingSlot[],
  books: Series[],
  visibleId: (id: string) => string,
) {
  const ids = new Set(entries.map((entry) => visibleId(entry.anchor)));
  const locations = new Map<string, { series: Series; chapter: Chapter }>();
  for (const series of books) {
    for (const chapter of series.chapters) {
      for (const page of chapter.pieces) {
        if (ids.has(page.id)) locations.set(page.id, { series, chapter });
      }
    }
  }
  const included = new Set<string>();
  return entries.map((entry) => {
    const current = locations.get(visibleId(entry.anchor));
    const available =
      current && current.series.shelfId === entry.shelf && !included.has(current.chapter.key);
    if (available) included.add(current.chapter.key);
    return { entry, current: available ? current : undefined };
  });
}

export function readListProgress(
  raw: string | null,
): Record<string, unknown> & { readLater?: ReadingSlot[] } {
  const data = JSON.parse(raw ?? "{}");
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    (data.readLater !== undefined && !validReadingList(data.readLater))
  ) {
    throw Error("Unreadable reading list. Restore a trusted backup before editing.");
  }
  return data;
}

export function saveReadingList(
  storage: Pick<Storage, "getItem" | "setItem">,
  key: string,
  before: ReadingSlot[],
  after: ReadingSlot[],
) {
  const data = readListProgress(storage.getItem(key));
  if (JSON.stringify(data.readLater ?? []) !== JSON.stringify(before)) {
    throw Error("The reading list changed in another tab. Reopen it and retry.");
  }
  if (!validReadingList(after)) throw Error("Check the selected chapters.");
  storage.setItem(key, JSON.stringify({ ...data, readLater: after }));
}
