import { dialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { MAX_READER_TRIM, validReaderTrim } from "@/lib/reader-trim";
import { pageTargets } from "@/lib/page-targets";
import { noteSources } from "@/lib/notebook";
import { TextSearch } from "./text-search";
import { Notebook } from "./notebook";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Bookmark, ChevronLeft, ChevronRight, EyeOff, ScanSearch, Settings2, Minus, Plus } from "lucide-react";
import { pieceObjectUrl, type Piece } from "@/lib/cabinet-store";
import type { Series } from "@/lib/library";
import "./reader.css";

// The cabinet already grouped the full collection and resolved joined pages.
// Use the same snapshot for navigation, citations and searchable text.
export type ReaderIndex = {
  library: readonly Series[];
  byId: ReadonlyMap<string, Piece>;
  visibleId: (id: string) => string;
};

type Fit = "width" | "height" | "page";
type Options = { mode: "single" | "spread" | "scroll"; rtl: boolean; fit: Fit; cover: boolean; trim: number };

function loadOptions(key: string, rtl: boolean, fit: Fit): Options {
  let saved: Partial<Options> = {};
  try { saved = JSON.parse(localStorage.getItem(key) || "{}") ?? {}; } catch { /* Defaults still work offline. */ }
  return {
    mode: saved.mode === "spread" || saved.mode === "scroll" ? saved.mode : "single",
    rtl: typeof saved.rtl === "boolean" ? saved.rtl : rtl,
    fit: saved.fit === "height" || saved.fit === "width" || saved.fit === "page" ? saved.fit : fit,
    cover: saved.cover !== false,
    trim: validReaderTrim(saved.trim) ? saved.trim : 0,
  };
}

function sheets(pieces: Piece[], spread: boolean, cover: boolean) {
  const groups: number[][] = [];
  const portrait = (piece?: Piece) => !!piece && piece.width <= piece.height;
  for (let i = 0; i < pieces.length; i++) {
    const pair = spread && (i > 0 || !cover) && portrait(pieces[i]) && portrait(pieces[i + 1]);
    groups.push(pair ? [i, ++i] : [i]);
  }
  return groups;
}

export function ReadView({
  indexData,
  seriesName, chapterLabel, pieces, cursorId, rtl, fit, onCursor, onOpen, onBack, listPosition,
  onPrevChapter, onNextChapter, onBookmark, onSeen, bookmarkIds = [], onNoteJump,
}: {
  indexData: ReaderIndex;
  seriesName?: string;
  listPosition?: string;
  chapterLabel: string;
  pieces: Piece[];
  cursorId: string | null;
  rtl: boolean;
  fit: Fit;
  onCursor: (id: string) => void;
  onOpen: (id: string) => void;
  onBack: () => void;
  onPrevChapter: () => void;
  onNextChapter: () => void;
  onFit: (fit: Fit) => void;
  onDirection: () => void;
  onBookmark: (ids: string[], active: boolean) => void;
  onSeen?: (id: string) => void;
  bookmarkIds?: string[];
  onNoteJump?: (id: string) => void;
}) {
  const key = "vitrine-reader:" + pieces[0]?.shelfId;
  const [prefs, setPrefs] = useState(() => loadOptions(key, rtl, fit));
  const canTrim = typeof CSS !== "undefined" && CSS.supports("object-view-box", "inset(5%)");
  const [showFull, setShowFull] = useState(false);
  const trim = canTrim && !showFull ? prefs.trim : 0;
  const [zoom, setZoom] = useState(100);
  const focalPoint = useRef<{ x: number; y: number } | null>(null);
  const [hidden, setHidden] = useState(false);
  const [settings, setSettings] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLSelectElement>(null);
  const trimSlider = useRef<HTMLInputElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const scrollCursor = useRef<string | null>(null);
  const alignedTop = useRef<number | null>(null);
  const index = Math.max(0, pieces.findIndex(p => p.id === cursorId));
  const current = pieces[index];
  // A disputed alias or an ID now active elsewhere cannot own this
  // page's bookmark. Use the same projection as the notebook and gallery.
  const belongsHere = (id: string) => indexData.visibleId(id) === current.id;
  const anchors = current ? pageTargets(current).map(target => target.id).filter(belongsHere) : [];
  const parts = current ? noteSources(current).leaves.filter(belongsHere) : [];
  if (current && !parts.length) parts.push(current.id);
  const bookmarked = anchors.some(id => bookmarkIds.includes(id));
  function toggleBookmark() {
    onBookmark(bookmarked ? anchors : parts, !bookmarked);
  }
  const scrolling = prefs.mode === "scroll";
  const groups = sheets(pieces, prefs.mode === "spread", prefs.cover);
  const groupIndex = groups.findIndex(group => group.includes(index));
  const group = groups[groupIndex] ?? [];
  const chapter = pieces[0]?.id;

  function change(update: Partial<Options>) {
    const next = { ...prefs, ...update };
    setPrefs(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Session-only preference. */ }
  }

  // Keep the point under the centre of the reading area stable during magnification.
  function magnify(target: number) {
    const next = Math.max(100, Math.min(400, target));
    const node = stage.current;
    if (!node || next === zoom) return;
    focalPoint.current = {
      x: (node.scrollLeft + node.clientWidth / 2) / node.scrollWidth,
      y: (node.scrollTop + node.clientHeight / 2) / node.scrollHeight,
    };
    setZoom(next);
  }

  useLayoutEffect(() => {
    const node = stage.current;
    const centre = focalPoint.current;
    if (!node || !centre) return;
    node.scrollLeft = centre.x * node.scrollWidth - node.clientWidth / 2;
    node.scrollTop = centre.y * node.scrollHeight - node.clientHeight / 2;
    // The centre of the stage may belong to a neighbouring page after an
    // explicit jump to a short spread. Preserve the selected page in that
    // case, but leave the focal point alone after a manual vertical pan.
    if (scrolling && alignedTop.current !== null) {
      const image = pagesRef.current?.children[index]?.getBoundingClientRect();
      const middle = node.getBoundingClientRect().top + node.clientHeight / 2;
      if (image && (middle < image.top || middle >= image.bottom)) alignPage(index);
      else alignedTop.current = node.scrollTop;
    }
    focalPoint.current = null;
  }, [zoom, scrolling, index]);

  function alignPage(i: number) {
    const node = stage.current;
    const image = pagesRef.current?.children[i];
    if (!node || !image) return;
    node.scrollTop += image.getBoundingClientRect().top - node.getBoundingClientRect().top;
    // A short spread may never reach the viewport midpoint, especially at
    // the chapter end. Remember the actual position after browser clamping.
    alignedTop.current = node.scrollTop;
  }

  function jump(i: number) {
    const page = pieces[i];
    if (!page) return;
    scrollCursor.current = null;
    if (scrolling && i === index) alignPage(i);
    onCursor(page.id);
  }
  function advance(delta: number) {
    const next = groups[groupIndex + delta];
    if (next) jump(next[0]);
    else if (delta > 0) onNextChapter();
    else onPrevChapter();
  }
  function canTurnByTouch(node: HTMLDivElement) {
    return !settings && !scrolling && zoom === 100 && (window.visualViewport?.scale ?? 1) <= 1 &&
      node.scrollWidth <= node.clientWidth;
  }

  useLayoutEffect(() => {
    stage.current?.focus({ preventScroll: true });
  }, [hidden]);

  function toggle() {
    setSettings(false);
    setHidden(value => !value);
  }

  useLayoutEffect(() => {
    const node = stage.current;
    if (!node) return;
    if (scrolling) {
      if (cursorId !== scrollCursor.current) alignPage(index);
      scrollCursor.current = null;
    } else {
      node.scrollTop = 0;
      node.scrollLeft = prefs.rtl ? node.scrollWidth : 0;
    }
  }, [cursorId, index, chapter, scrolling, prefs.rtl, prefs.fit, prefs.mode, prefs.cover]);

  function trackScroll() {
    const node = stage.current;
    if (!node || !scrolling || node.scrollTop === alignedTop.current) return;
    // Reducing the text size can give the stage more height and clamp
    // its bottom edge again without a reader gesture.
    if (alignedTop.current !== null && alignedTop.current > node.scrollTop &&
        node.scrollTop === node.scrollHeight - node.clientHeight) {
      alignedTop.current = node.scrollTop;
      return;
    }
    alignedTop.current = null;
    const y = node.getBoundingClientRect().top + node.clientHeight / 2;
    // Continuous pages are stacked in DOM order, even in RTL. Find the
    // first bottom below the centre without measuring every preceding page.
    const images = pagesRef.current?.children;
    if (!images) return;
    let low = 0;
    let high = images.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (images[mid].getBoundingClientRect().bottom > y) high = mid;
      else low = mid + 1;
    }
    const id = pieces[low]?.id;
    if (id && id !== cursorId) {
      scrollCursor.current = id;
      onCursor(id);
    }
  }

  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.matches("input,select,textarea")) {
        if (event.key === "Escape") stage.current?.focus({ preventScroll: true });
        event.stopPropagation();
        return;
      }
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      const k = event.key.toLowerCase();
      if (target instanceof HTMLButtonElement && (k === " " || k === "enter")) return;
      if (k === "=" || k === "+") magnify(zoom + 25);
      else if (k === "-" || k === "_") magnify(zoom - 25);
      else if (k === "0") magnify(100);
      else if (event.shiftKey && k.startsWith("arrow")) {
        const x = k === "arrowleft" ? -1 : k === "arrowright" ? 1 : 0;
        const y = k === "arrowup" ? -1 : k === "arrowdown" ? 1 : 0;
        stage.current?.scrollBy(x * 96, y * 96);
      }
      else if (k === "arrowleft") advance(prefs.rtl ? 1 : -1);
      else if (k === "arrowright") advance(prefs.rtl ? -1 : 1);
      else if (k === "s" || k === "d" || k === "pagedown" || k === "arrowdown") advance(1);
      else if (k === "w" || k === "a" || k === "pageup" || k === "arrowup") advance(-1);
      else if (k === "home") jump(0);
      else if (k === "end") jump(pieces.length - 1);
      else if (k === "t" && canTrim && prefs.trim > 0) {
        if (!event.repeat) setShowFull((full) => !full);
      }
      else if (k === "b") toggleBookmark();
      else if (k === "i" && current) onOpen(current.id);
      else if (k === "h" || k === " " || (k === "enter" && target === stage.current)) toggle();
      else if (k === "escape" && hidden) setHidden(false);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", keyboard, true);
    return () => window.removeEventListener("keydown", keyboard, true);
  });

  function jumpToPage(id: string) {
    const target = pieces.findIndex(piece => piece.id === id);
    if (target >= 0) jump(target);
    else onNoteJump?.(id);
  }

  if (!current) return null;
  // Keep the active zoom control in the focus order at either limit.
  const zoomButtons = (
    <div className="vr-zoom" role="group" aria-label="Page zoom">
      <button type="button" aria-label="Zoom out" aria-keyshortcuts="-" title="Zoom out (-)"
        aria-disabled={zoom === 100} onClick={zoom === 100 ? undefined : () => magnify(zoom - 25)}><Minus /></button>
      <button type="button" aria-label={"Reset zoom · " + zoom + "%"} aria-keyshortcuts="0" title="Reset zoom (0)"
        onClick={() => magnify(100)}>{zoom}%</button>
      {/* Native output and role=status announce changes politely. Explicit
          aria-live would exempt the background controls from modal hiding. */}
      <span className="sr-only" role="status">Zoom {zoom}%</span>
      <button type="button" aria-label="Zoom in" aria-keyshortcuts="= Plus" title="Zoom in (+)"
        aria-disabled={zoom === 400} onClick={zoom === 400 ? undefined : () => magnify(zoom + 25)}><Plus /></button>
    </div>
  );
  const area = scrolling ? pieces.map((_, i) => i) : group;
  const display = group.length === 2 ? (group[0]+1) + "–" + (group[1]+1) : String(index + 1);
  return (
    <section className="vr" aria-label="Reader" data-hidden={hidden}>
      <Dialog.Root open={settings} onOpenChange={setSettings}>
      {!hidden && <header className="vr-tools">
        <button onClick={onBack} aria-label="Library" title="Library"><ArrowLeft /></button>
        <h2>{seriesName && <small>{listPosition && "Read later · " + listPosition + " · "}{seriesName}</small>}{chapterLabel}
          {trim > 0 && <small>Trimmed {trim}% per edge</small>}
        </h2>
        {zoomButtons}
        <button onClick={toggleBookmark} aria-pressed={bookmarked} aria-label="Bookmark" title="Bookmark (B)">
          <Bookmark fill={bookmarked ? "currentColor" : "none"} />
        </button>
        <Notebook indexData={indexData} current={{id:current.id,series:seriesName ?? "Untitled",chapter:chapterLabel,page:index+1}}
          parts={parts} bookmarkIds={bookmarkIds} onBookmark={id => onBookmark([id], true)}
          onJump={jumpToPage}/>
        <TextSearch indexData={indexData} current={current} onJump={jumpToPage}/>
        <button onClick={() => onOpen(current.id)} title="Inspect (I)" aria-label="Inspect"><ScanSearch /></button>
        <Dialog.Trigger title="Reading settings" aria-label="Reading settings"><Settings2 /></Dialog.Trigger>
        <button onClick={toggle} aria-label="Hide controls" title="Hide controls (H)"><EyeOff /></button>
      </header>}
      <Dialog.Overlay className="absolute inset-0 z-10" />
      <Dialog.Content {...dialogFocus} className="vr-options"
        onOpenAutoFocus={event => { event.preventDefault(); layout.current?.focus(); }}
        onKeyDown={event => event.stopPropagation()}>
        <Dialog.Title asChild><strong>Reading settings</strong></Dialog.Title>
        <Dialog.Description>Changes apply to this series.</Dialog.Description>
        <div className="vr-options-zoom"><span>Zoom</span>{zoomButtons}</div>
        <label>Layout <select ref={layout} aria-label="Layout" value={prefs.mode} onChange={e => change({ mode: e.target.value as Options["mode"] })}>
          <option value="single">Single page</option>
          <option value="spread">Facing pages</option>
          <option value="scroll">Continuous</option>
        </select></label>
        {!scrolling && <label>Fit <select aria-label="Fit" value={prefs.fit} onChange={e => change({ fit: e.target.value as Fit })}>
          <option value="page">Whole page</option><option value="width">Width</option><option value="height">Height</option>
        </select></label>}
        {prefs.mode === "spread" && <label>Cover alone <input type="checkbox" checked={prefs.cover} onChange={e => change({ cover: e.target.checked })} /></label>}
        <label>Direction <select aria-label="Direction" value={prefs.rtl ? "rtl" : "ltr"} onChange={e => change({ rtl: e.target.value === "rtl" })}>
          <option value="rtl">Right to left</option><option value="ltr">Left to right</option>
        </select></label>
        {canTrim ? (
          <div className="vr-trim">
            <label>Trim margins
              <input ref={trimSlider} type="range" min={0} max={MAX_READER_TRIM} step={1} value={prefs.trim}
                aria-label="Trim margins" aria-valuetext={prefs.trim + "% per edge"}
                onChange={e => { setShowFull(false); change({ trim: Number(e.target.value) }); }} />
              <span>{prefs.trim}%</span>
            </label>
            {prefs.trim > 0 && <>
              <p>Hides {prefs.trim}% from each edge for this series. Original files and exports stay intact.</p>
              <div>
                <button aria-pressed={showFull} aria-keyshortcuts="T" onClick={() => setShowFull(!showFull)}>
                  Show full margins (T)
                </button>
                <button onClick={() => { trimSlider.current?.focus(); setShowFull(false); change({ trim: 0 }); }}>Reset trim</button>
              </div>
            </>}
          </div>
        ) : (
          <p>This browser cannot trim margins. Showing the full image.</p>
        )}
        <p>Use + and - to zoom, 0 to reset and Shift with the arrow keys to pan.</p>
        <p>Tap the centre or press H to show or hide controls. Swipe or tap an edge to turn a page when it fits the screen. Drag to pan when zoomed.</p>
        <p>Use arrows to turn pages and [ or ] for chapters.</p>
        <Dialog.Close>Done</Dialog.Close>
      </Dialog.Content>
      </Dialog.Root>
      <div ref={stage} className="vr-stage" role="region" tabIndex={0}
        data-swipe-turn={!settings && !scrolling && zoom === 100 && prefs.fit === "page" ? "true" : undefined}
        aria-label={hidden ? "Reading area. Press Enter to show controls." : "Reading area"}
        aria-keyshortcuts="Enter H" onScroll={trackScroll}
        onTouchCancel={() => { touch.current = null; }}
        onTouchStart={e => {
          const t = e.touches[0];
          touch.current = e.touches.length === 1 && canTurnByTouch(e.currentTarget) ? { x: t.clientX, y: t.clientY } : null;
        }}
        onTouchEnd={e => {
          const start = touch.current;
          touch.current = null;
          if (!start || e.touches.length || !e.changedTouches.length || !canTurnByTouch(e.currentTarget)) return;
          const end = e.changedTouches[0];
          const dx = end.clientX - start.x;
          const dy = end.clientY - start.y;
          if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.6) {
            advance((dx > 0) === prefs.rtl ? 1 : -1);
          } else if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
            // Handle single-finger taps directly when touch-action blocks horizontal
            // swipe-back navigation (Chrome 159 omits synthetic click after a drag).
            if (e.cancelable) e.preventDefault();
            const bounds = e.currentTarget.getBoundingClientRect();
            const x = (end.clientX - bounds.left) / bounds.width;
            if (x < .24 || x > .76) advance((x < .24) === prefs.rtl ? 1 : -1);
            else toggle();
          }
        }}
        onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          const x = (event.clientX - bounds.left) / bounds.width;
          if (event.detail && !scrolling && (x < .24 || x > .76)) {
            if (canTurnByTouch(event.currentTarget)) advance((x < .24) === prefs.rtl ? 1 : -1);
          } else toggle();
        }}>
        <div ref={pagesRef} className="vr-pages" style={{
          width: zoom + "%",
          height: scrolling ? "auto" : zoom + "%",
          maxWidth: scrolling ? 1050 * zoom / 100 : undefined,
        }} data-fit={scrolling ? "scroll" : prefs.fit} data-rtl={prefs.rtl} data-pair={group.length === 2}>
          {area.map(i => {
            const piece = pieces[i];
            return <img key={piece.id} src={pieceObjectUrl(piece.id) ?? undefined} alt={piece.title}
              style={trim ? { objectViewBox: "inset(" + trim + "%)" } : undefined}
              loading={scrolling && i !== index ? "lazy" : "eager"} draggable={false}
              width={piece.width || 600} height={piece.height || 900}
              onLoad={() => { if (i !== index && !scrolling) onSeen?.(piece.id); }} />;
          })}
        </div>
      </div>
      {!hidden && <footer className="vr-tools" data-rtl={prefs.rtl}>
        <button aria-label="Previous page" title={groupIndex === 0 ? "Previous chapter" : "Previous page"} onClick={() => advance(-1)}>
          {prefs.rtl ? <ChevronRight /> : <ChevronLeft />}
        </button>
        <input type="range" min={1} max={pieces.length} value={index + 1} dir={prefs.rtl ? "rtl" : "ltr"} aria-label="Page" onChange={e => jump(Number(e.target.value)-1)} />
        <output>{display} of {pieces.length}</output>
        <button aria-label="Next page" title={groupIndex === groups.length-1 ? "Next chapter" : "Next page"} onClick={() => advance(1)}>
          {prefs.rtl ? <ChevronLeft /> : <ChevronRight />}
        </button>
      </footer>}
    </section>
  );
}
