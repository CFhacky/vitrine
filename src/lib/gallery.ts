import type { Series } from "./library.ts";

export type ShelfOrder = "recent" | "title" | "added" | "unread";
export const collections = {
  all: "All series",
  reading: "In progress",
  unopened: "Unopened",
  read: "Read",
  bookmarked: "Bookmarked",
  gaps: "Chapter gaps",
  today: "Added today",
};
export type Collection = keyof typeof collections;

type Visit = {
  pageId: string;
  chapterKey: string;
  series: string;
  chapter: string;
  page: number;
  total: number;
};

// The caller resolves joined and relinked references to visible pages first.
// Build the history and gallery in a single pass without touching image data.
export function galleryIndex(
  series: Series[],
  history: readonly string[],
  bookmarks: readonly string[],
  order: ShelfOrder,
  covers: Record<string, string>,
) {
  const recent = [...new Set(history)].slice(0, 60);
  const ranks = new Map(recent.map((id, i) => [id, i]));
  const visited = new Map<string, Visit>();
  const marked = new Set(bookmarks);
  const entries = series.map((book) => {
    let recency = Infinity;
    let newest = 0;
    let position = "";
    let hasCover = false;
    let bookmarked = false;
    let total = 0;
    for (const chapter of book.chapters) {
      total += chapter.pieces.length;
      for (const [index, piece] of chapter.pieces.entries()) {
        const rank = ranks.get(piece.id);
        if (rank !== undefined) {
          visited.set(piece.id, {
            pageId: piece.id,
            chapterKey: chapter.key,
            series: book.name,
            chapter: chapter.label,
            page: index + 1,
            total: chapter.pieces.length,
          });
          if (rank < recency) {
            recency = rank;
            position = chapter.label + " · p. " + (index + 1);
          }
        }
        if (marked.has(piece.id)) bookmarked = true;
        if (piece.id === covers[book.shelfId]) hasCover = true;
        newest = Math.max(newest, piece.savedAt);
      }
    }
    const cover = hasCover ? covers[book.shelfId] : book.coverId;
    const matches: Record<Collection, boolean> = {
      all: true,
      reading: book.unread > 0 && book.unread < total,
      unopened: book.unread === total,
      read: book.unread === 0,
      bookmarked,
      gaps: book.gaps.length > 0,
      today: book.addedToday > 0,
    };
    return { book, cover, recency, newest, position, matches };
  });
  entries.sort((a, b) => {
    const byTitle = a.book.name.localeCompare(b.book.name, undefined, { numeric: true });
    if (order === "title") return byTitle;
    if (order === "unread") return b.book.unread - a.book.unread || byTitle;
    if (order === "recent" && a.recency !== b.recency) return a.recency - b.recency;
    return b.newest - a.newest || byTitle;
  });
  const visits = recent.flatMap((id) => visited.get(id) ?? []);
  return { entries, visits };
}
