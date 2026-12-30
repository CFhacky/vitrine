import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRight, BookOpen, LibraryBig, Moon, Sun, History } from "lucide-react";
import type { Chapter, Series } from "@/lib/library";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import { collections, galleryIndex, type Collection, type ShelfOrder } from "@/lib/gallery";
import "./gallery.css";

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
        <button type="button" className="vt-cta" data-library-anchor="spotlight" onClick={onRead}>
          {isResume ? "Resume" : "Start reading"} <ArrowRight size={18}/>
        </button>
      </div>
    </section>
  );
}

export type { ShelfOrder } from "@/lib/gallery";

export function CoverGallery({ series, records, history, bookmarks, onRead, onOpen, order, covers, collection, setCollection, showHistory, setShowHistory }: {
  series: Series[];
  records: Record<string, { edition?: string }>;
  history: string[];
  bookmarks: string[];
  onRead: (chapterKey: string, pageId: string) => void;
  onOpen: (shelfId: string) => void;
  order: ShelfOrder;
  covers: Record<string, string>;
  collection: Collection;
  setCollection: (value:Collection)=>void;
  showHistory: boolean;
  setShowHistory: (value:boolean)=>void;
}) {
  const historyToggle = useRef<HTMLButtonElement>(null);
  function closeHistory(event: KeyboardEvent) {
    if (!showHistory || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    setShowHistory(false);
    historyToggle.current?.focus();
  }
  const collectionPicker = useRef<HTMLSelectElement>(null);
  const { entries, visits } = galleryIndex(series, history, bookmarks, order, covers);
  const shown = entries.filter((entry) => entry.matches[collection]);
  return (
    <>
      {entries.length > 0 && <div className="vt-collections">
        <label>Collection
          <select ref={collectionPicker} data-library-anchor="collection" value={collection} aria-label="Smart collection" onChange={(event) => setCollection(event.target.value as Collection)}>
            {(Object.keys(collections) as Collection[]).map((key) =>
              <option key={key} value={key}>{collections[key]} ({entries.filter((entry) => entry.matches[key]).length})</option>
            )}
          </select>
        </label>
        <span role="status" className="sr-only">{shown.length} series shown</span>
        {visits.length > 0 && <button type="button" ref={historyToggle} aria-expanded={showHistory} data-library-anchor="history" aria-controls="vt-history"
          onKeyDown={closeHistory} onClick={() => setShowHistory(!showHistory)}><History size={18} /> Reading history</button>}
      </div>}
      {visits.length > 0 && <section id="vt-history" className="vt-history" aria-label="Reading history" hidden={!showHistory}>
        <p>Up to 60 recent pages from all series, most recent first. Choose a page to reopen it. Press Escape to close history.</p>
        {showHistory && <ol onKeyDown={closeHistory}>
          {visits.map((visit) => <li key={visit.pageId}>
            <button type="button" data-library-anchor={"visit-" + visit.pageId} onClick={() => onRead(visit.chapterKey, visit.pageId)}>
              <strong>{visit.series}</strong>
              <span>{visit.chapter} · Page {visit.page} of {visit.total}</span>
            </button>
          </li>)}
        </ol>}
      </section>}
      {entries.length > 0 && !shown.length && <div className="vt-empty">
        <p>No series in this collection.</p>
        <button type="button" onClick={() => {
          setCollection("all");
          collectionPicker.current?.focus();
        }}>Show all series</button>
      </div>}
      <div className="vt-gallery">
      {shown.map(({ book, cover, position }) => {
        const src = cover && pieceObjectUrl(cover);
        const count = book.chapters.length;
        return (
          <button key={book.shelfId} type="button" className="vt-volume" data-library-anchor={"cover-" + book.shelfId} onClick={() => onOpen(book.shelfId)}
            onFocus={({ currentTarget }) => {
              // A tall cover can entirely hide its title on Tab. Do not
              // move a pointer target between mouse down and click.
              if (!currentTarget.matches(":focus-visible") || currentTarget.offsetHeight <= window.innerHeight) return;
              const title = currentTarget.querySelector("strong");
              if (title) title.scrollIntoView({ block: title.offsetHeight > window.innerHeight ? "start" : "center" });
            }}>
            <span className="vt-cover">
              {src ? <img loading="lazy" decoding="async" src={src} alt="" /> : (
                <span className="vt-placeholder"><LibraryBig size={24}/>{book.name}</span>
              )}
            </span>
            <strong>{book.name}</strong>
            <span className="text-sm text-muted">
              {records[book.shelfId]?.edition && <span className="block">{records[book.shelfId].edition}</span>}
              {position || (count + (count === 1 ? " chapter" : " chapters"))}
              {book.unread === 0 ? " · Read" : null}
            </span>
            {book.gaps.length > 0 && <span className="block text-sm text-brass">{book.gaps.length} gaps</span>}
          </button>
        );
      })}
      </div>
    </>
  );
}
