import { useEffect, useState } from "react";
import { ArrowRight, BookOpen, LibraryBig, Moon, Sun } from "lucide-react";
import type { Chapter, Series } from "@/lib/library";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import type { Progress } from "@/lib/progress";

type Appearance = "archive" | "midnight" | "mono";
const themes: Appearance[] = ["archive", "midnight", "mono"];

export function AppearancePicker() {
  const [theme, setTheme] = useState<Appearance>("archive");
  useEffect(() => {
    try {
      const selected = localStorage.getItem("vitrine-theme") as Appearance;
      if (themes.includes(selected)) {
        document.documentElement.dataset.theme = selected;
        setTheme(selected);
      }
    } catch {
      // Storage restrictions should not prevent changing the active theme.
    }
  }, []);
  return (
    <label className="vt-theme" title="Appearance">
      {theme === "archive" ? <Sun size={19}/> : theme === "midnight" ? <Moon size={19}/> : <BookOpen size={19}/>}
      <select aria-label="Appearance" value={theme} onChange={(event) => {
        const selected = event.target.value as Appearance;
        setTheme(selected);
        document.documentElement.dataset.theme = selected;
        try { localStorage.setItem("vitrine-theme", selected); } catch { /* Session only. */ }
      }}>
        <option value="archive">Archive</option>
        <option value="midnight">Midnight</option>
        <option value="mono">Monochrome</option>
      </select>
    </label>
  );
}

export function ReadingSpotlight({ chapter, pageId, isResume, onRead, coverId }: {
  chapter: Chapter & { seriesName: string };
  pageId: string;
  isResume: boolean;
  onRead: () => void;
  coverId?: string | null;
}) {
  const src = pieceObjectUrl(coverId ?? chapter.pieces[0]?.id ?? pageId);
  const page = chapter.pieces.findIndex((item) => item.id === pageId) + 1;
  return (
    <section className="vt-feature" aria-label={isResume ? "Continue reading" : "Start reading"}>
      {src ? <img alt="" className="vt-feature-art" src={src} /> : null}
      <div className="vt-feature-copy">
        <p className="vt-kicker">{isResume ? "Continue reading" : "Start reading"}</p>
        <h2>{chapter.seriesName}</h2>
        <p className="text-sm tabular-nums">{chapter.label} · Page {page} of {chapter.pieces.length}</p>
        <button type="button" className="vt-cta" onClick={onRead}>
          {isResume ? "Resume" : "Start reading"} <ArrowRight size={18}/>
        </button>
      </div>
    </section>
  );
}

export type ShelfOrder = "recent" | "title" | "added" | "unread";
export function CoverGallery({ series, progress, onOpen, order, covers }: {
  series: Series[];
  progress: Progress;
  onOpen: (shelfId: string) => void;
  order: ShelfOrder;
  covers: Record<string, string>;
}) {
  const history = new Map(progress.history.map((id, i) => [id, i]));
  const entries = series.map((book) => {
    let recency = Infinity;
    let newest = 0;
    let position = "";
    let hasCover = false;
    for (const chapter of book.chapters) {
      for (const [index, piece] of chapter.pieces.entries()) {
        const rank = history.get(piece.id);
        if (rank !== undefined && rank < recency) {
          recency = rank;
          position = chapter.label + " · p. " + (index + 1);
        }
        if (piece.id === covers[book.shelfId]) hasCover = true;
        newest = Math.max(newest, piece.savedAt);
      }
    }
    const cover = hasCover ? covers[book.shelfId] : book.coverId;
    return { book, cover, recency, newest, position };
  });
  entries.sort((a, b) => {
    const byTitle = a.book.name.localeCompare(b.book.name, undefined, { numeric: true });
    if (order === "title") return byTitle;
    if (order === "unread") return b.book.unread - a.book.unread || byTitle;
    if (order === "recent" && a.recency !== b.recency) return a.recency - b.recency;
    return b.newest - a.newest || byTitle;
  });
  return (
    <div className="vt-gallery">
      {entries.map(({ book, cover, position }) => {
        const src = cover && pieceObjectUrl(cover);
        const count = book.chapters.length;
        return (
          <button key={book.shelfId} type="button" className="vt-volume" onClick={() => onOpen(book.shelfId)}>
            <span className="vt-cover">
              {src ? <img loading="lazy" decoding="async" src={src} alt="" /> : (
                <span className="vt-placeholder"><LibraryBig size={24}/>{book.name}</span>
              )}
            </span>
            <strong>{book.name}</strong>
            <span className="text-sm text-muted">
              {position || (count + (count === 1 ? " chapter" : " chapters"))}
              {book.unread === 0 ? " · Read" : null}
            </span>
            {book.gaps.length > 0 && <span className="block text-sm text-brass">{book.gaps.length} gaps</span>}
          </button>
        );
      })}
    </div>
  );
}
