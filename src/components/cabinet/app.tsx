import { BookOpen, FolderOutput, ImagePlus, Keyboard, LayoutGrid, List, Loader2, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/cabinet/button";
import { Inspector } from "@/components/cabinet/inspector";
import { KeysSheet } from "@/components/cabinet/keys-sheet";
import { SaveDesk } from "@/components/cabinet/save-desk";
import { appPath } from "@/lib/app-path";
import { CRAWL_DEPTH, descend, pushDescent, type Frame } from "@/lib/crawl";
import {
  UNSORTED_ID,
  addPiece,
  addShelf,
  bootCabinet,
  movePieces,
  nextOrder,
  pieceBlob,
  pieceObjectUrl,
  removePiece,
  clearAllPieces,
  removeShelf,
  renameShelf,
  restorePieces,
  tagPieces,
  useCabinet,
  type Piece,
  type Shelf,
} from "@/lib/cabinet-store";
import { fileSave } from "browser-fs-access";
import { chapterPdf } from "@/lib/chapter-pdf";
import { fileTitle, formatBytes } from "@/lib/format";
import { pictureFileName, type NamedFile } from "@/lib/export-set";
import { SAVE_CHANNEL, isSaveReady } from "@/lib/save-channel";
import { fitPicture } from "@/lib/fit-picture";
import { archivePath, buildLibrary, canonicalPage, chapterFolder, chapterId, chapterNumber, chapterQueue, chapterRanges, comicInfo, isCreditInsert, isCreditPage, pageFile, pageIndex, seriesTitle, storedChapterId } from "@/lib/library";
import { readProgress, writeProgress, type Progress } from "@/lib/progress";
import { gatherPage, type GatheredImage, type GatherResult } from "@/lib/gather.functions";
import {
  isControlTarget,
  isEditableTarget,
  matchKey,
  moveIndex,
  runsWhileTyping,
  type Command,
  type MoveDir,
} from "@/lib/keys";

const KEEP_LANES = 10;

function initialSort(): Sort {
  try {
    const saved = localStorage.getItem("vitrine-sort");
    if (saved === "newest" || saved === "oldest" || saved === "title" || saved === "scanned") return saved;
  } catch {
    // Private mode can refuse storage.
  }
  return "scanned";
}

function initialLayout(): "wall" | "index" | "read" {
  try {
    const saved = localStorage.getItem("vitrine-layout");
    if (saved === "wall" || saved === "index" || saved === "read") return saved;
  } catch {
    // Private mode can refuse storage.
  }
  return "wall";
}

function initialSize(): "s" | "m" | "l" {
  try {
    const saved = localStorage.getItem("vitrine-size");
    if (saved === "s" || saved === "m" || saved === "l") return saved;
  } catch {
    // Private mode can refuse storage.
  }
  return "m";
}

function initialUrl(): string {
  try {
    return localStorage.getItem("vitrine-url") ?? "";
  } catch {
    return "";
  }
}

function initialCaptions(): boolean {
  try {
    return localStorage.getItem("vitrine-captions") !== "0";
  } catch {
    return true;
  }
}

function focusVisible(ids: string[]) {
  for (const id of ids) {
    const node = document.getElementById(id);
    if (node && node.getClientRects().length > 0) {
      node.focus();
      return;
    }
  }
}

function chapterLabel(url: string): string {
  if (!url) return "This device";
  try {
    const path = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
    return path.replace(/[-_]+/g, " ").replace(/\.[a-z0-9]+$/i, "").slice(0, 42) || "Page";
  } catch {
    return "Page";
  }
}

const LOCAL_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

type View = { kind: "all" } | { kind: "shelf"; id: string } | { kind: "host"; host: string } | { kind: "tag"; tag: string };
type Sort = "newest" | "oldest" | "title" | "scanned";
type Corpus = GatherResult & { pagesRead: number; more: boolean };

const MAX_PICTURES = 30000;
const MAX_PAGES = 500;
const NEW_COLLECTION = "__collection__";

function normalizeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    return url.href;
  } catch {
    return value;
  }
}


function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 8 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1] ?? 0;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0), width: ((bytes[i + 7] ?? 0) << 8) | (bytes[i + 8] ?? 0) };
    }
    const length = ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0);
    if (length < 2) break;
    i += 2 + length;
  }
  return null;
}


async function whiteRatio(blob: Blob): Promise<number> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 24;
    const context = canvas.getContext("2d");
    if (!context) return 0;
    context.drawImage(bitmap, 0, 0, 24, 24);
    const data = context.getImageData(0, 0, 24, 24).data;
    let light = 0;
    const count = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 200 && (data[i + 1] ?? 0) > 200 && (data[i + 2] ?? 0) > 200) light += 1;
    }
    return count === 0 ? 0 : light / count;
  } finally {
    bitmap.close();
  }
}


async function brandRatio(blob: Blob): Promise<number> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 24;
    const context = canvas.getContext("2d");
    if (!context) return 0;
    context.drawImage(bitmap, 0, bitmap.height * 0.75, bitmap.width, bitmap.height * 0.25, 0, 0, 24, 24);
    const data = context.getImageData(0, 0, 24, 24).data;
    let orange = 0;
    const count = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      if (r > 170 && g < 140 && b < 100) orange += 1;
    }
    return count === 0 ? 0 : orange / count;
  } finally {
    bitmap.close();
  }
}

async function withoutCredits(images: GatheredImage[]): Promise<GatheredImage[]> {
  if (images.length === 0) return images;
  const suspects = new Set<number>([0]);
  for (let index = Math.max(0, images.length - 4); index < images.length; index += 1) suspects.add(index);
  const drop = new Set<string>();
  await Promise.all([...suspects].map(async (index) => {
    const image = images[index];
    if (!image) return;
    try {
      const pulled = await pullImage(image.url);
      const bytes = new Uint8Array(await pulled.blob.arrayBuffer());
      const size = jpegSize(bytes);
      const light = await whiteRatio(new Blob([bytes], { type: pulled.mime }));
      const brand = await brandRatio(new Blob([bytes], { type: pulled.mime }));
      if (size && isCreditInsert(size.width, size.height, image.alt, light, light, brand)) drop.add(image.url);
    } catch {
      // Keep a page we could not measure.
    }
  }));
  return images.filter((image) => !drop.has(image.url));
}

function isChapterImage(image: GatheredImage): boolean {
  const text = `${image.url} ${image.alt}`.toLowerCase();
  return !/ko-fi|cup-border|\/cropped-|favicon|gravatar/.test(text);
}

function orderedShelves(shelves: Shelf[]): Shelf[] {
  return [...shelves].sort((a, b) => {
    if (a.id === UNSORTED_ID) return -1;
    if (b.id === UNSORTED_ID) return 1;
    return a.createdAt - b.createdAt;
  });
}

function pictureTitle(image: GatheredImage, result: GatherResult, total: number): string {
  if (image.alt) return image.alt;
  if (total === 1) return result.title;
  try {
    const name = decodeURIComponent(new URL(image.url).pathname.split("/").pop() || "");
    const cleaned = fileTitle(name).replace(/^\d+px\s+/i, "");
    if (cleaned) return cleaned;
  } catch {
    // The address had no usable filename.
  }
  return result.title;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

async function pullImage(remote: string): Promise<{ blob: Blob; mime: string }> {
  let last = "Could not keep that picture.";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(appPath(`/api/image?url=${encodeURIComponent(remote)}`));
    if (response.ok) {
      const mime = (response.headers.get("content-type") || "image/jpeg").split(";")[0]?.trim() || "image/jpeg";
      const blob = await response.blob();
      return { blob: blob.slice(0, blob.size, mime), mime };
    }
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) last = body.error;
    } catch {
      // The body was not JSON.
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  throw new Error(last);
}

export function CabinetApp() {
  const cabinet = useCabinet();
  const [view, setView] = useState<View>({ kind: "all" });
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>(initialSort);
  const [chapter, setChapter] = useState("all");
  const [layout, setLayout] = useState<"wall" | "index" | "read">(initialLayout);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [size, setSize] = useState<"s" | "m" | "l">(initialSize);
  const [captions, setCaptions] = useState(initialCaptions);
  const [showGather, setShowGather] = useState(true);
  const [keysOpen, setKeysOpen] = useState(false);
  const [progress, setProgress] = useState<Progress>(readProgress);
  const [queueNote, setQueueNote] = useState("");
  const stopGather = useRef(false);
  const queueRef = useRef<string[]>([]);
  const busy = useRef(false);
  const filing = useRef(false);
  const clickLock = useRef(0);
  const pendingChapter = useRef<string | null>(null);
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [cols, setCols] = useState(2);
  const [openId, setOpenId] = useState<string | null>(null);
  const [url, setUrl] = useState(initialUrl);
  const [gathering, setGathering] = useState(false);
  const [result, setResult] = useState<Corpus | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [keeping, setKeeping] = useState(false);
  const [keepProgress, setKeepProgress] = useState("");
  const [fileShelf, setFileShelf] = useState(UNSORTED_ID);
  const [shelfName, setShelfName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [gatherNote, setGatherNote] = useState("");
  const [gatherHint, setGatherHint] = useState("");
  const [credits, setCredits] = useState<Set<string>>(new Set());
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [undoCount, setUndoCount] = useState(0);
  const [bulkShelf, setBulkShelf] = useState(UNSORTED_ID);
  const [bulkTag, setBulkTag] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [framed, setFramed] = useState(true);
  const [handoff, setHandoff] = useState<{ label: string; files: NamedFile[] } | null>(null);
  const [openGather, setOpenGather] = useState<string | null>(null);
  const [pdfChapters, setPdfChapters] = useState<Set<string>>(new Set());
  const [makingPdf, setMakingPdf] = useState(false);
  const saveListener = useRef<((event: MessageEvent) => void) | null>(null);
  const dragDepth = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const undoStack = useRef<{ piece: Piece; blob: Blob }[][]>([]);
  const wantScroll = useRef(false);
  const anchor = useRef<number | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const gatherRef = useRef<(target?: string) => Promise<void>>(async () => {});
  const creditProbe = useRef(new Set<string>());
  const rejected = useRef(new Set<string>());
  const act = useRef<(command: Command, target: EventTarget | null) => void>(() => {});

  useEffect(() => {
    void bootCabinet();
    setFramed(window.parent !== window);
  }, []);

  useEffect(() => {
    if (view.kind === "shelf") setFileShelf(view.id);
    if (pendingChapter.current) {
      setChapter(pendingChapter.current);
      pendingChapter.current = null;
      return;
    }
    setChapter("all");
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem("vitrine-sort", sort);
    } catch {
      // Ignore a full or private store.
    }
  }, [sort]);

  useEffect(() => {
    try {
      localStorage.setItem("vitrine-layout", layout);
    } catch {
      // Ignore a full or private store.
    }
  }, [layout]);

  useEffect(() => {
    try {
      localStorage.setItem("vitrine-size", size);
    } catch {
      // Ignore a full or private store.
    }
  }, [size]);

  useEffect(() => {
    try {
      if (url.trim()) localStorage.setItem("vitrine-url", url.trim());
    } catch {
      // Ignore a full or private store.
    }
  }, [url]);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const text = event.clipboardData?.getData("text/plain")?.trim() ?? "";
      if (!/^https?:\/\//i.test(text)) return;
      event.preventDefault();
      void gatherRef.current(text);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("vitrine-captions", captions ? "1" : "0");
    } catch {
      // Ignore a full or private store.
    }
  }, [captions]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = matchKey(event);
      if (!command) return;
      if (isEditableTarget(event.target) && !runsWhileTyping(command.id)) return;
      if (isControlTarget(event.target) && (command.id === "open" || command.id === "mark")) return;
      event.preventDefault();
      act.current(command, event.target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    return () => {
      if (saveListener.current) window.removeEventListener("message", saveListener.current);
    };
  }, []);

  const shelves = orderedShelves(cabinet.shelves);
  const shelfNameOf = (id: string) => shelves.find((shelf) => shelf.id === id)?.name ?? "Unsorted";

  const hosts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const piece of cabinet.pieces) {
      if (!piece.host || piece.host === "This device") continue;
      counts.set(piece.host, (counts.get(piece.host) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [cabinet.pieces]);

  const tags = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const piece of cabinet.pieces) {
      for (const tag of piece.tags) {
        const key = tag.toLowerCase();
        const prev = counts.get(key);
        if (prev) prev.count += 1;
        else counts.set(key, { label: tag, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [cabinet.pieces]);

  const inArea = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return cabinet.pieces.filter((piece) => {
      if (view.kind === "shelf" && piece.shelfId !== view.id) return false;
      if (view.kind === "host" && piece.host !== view.host) return false;
      if (view.kind === "tag" && !piece.tags.some((tag) => tag.toLowerCase() === view.tag.toLowerCase())) return false;
      if (!needle) return true;
      return [piece.title, piece.artist, piece.notes, piece.host, piece.tags.join(" "), piece.sourcePage]
        .join("\n")
        .toLowerCase()
        .includes(needle);
    });
  }, [cabinet.pieces, query, view]);

  const chapters = useMemo(() => {
    const groups = new Map<string, { url: string; count: number; label: string }>();
    for (const piece of inArea) {
      const track = storedChapterId(piece) || piece.sourcePage || piece.id;
      const current = groups.get(track);
      if (current) {
        current.count += 1;
        continue;
      }
      const number = chapterNumber(piece.sourcePage, piece.title);
      groups.set(track, {
        url: track,
        count: 1,
        label: number !== null ? `Chapter ${number}` : chapterLabel(piece.sourcePage),
      });
    }
    return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  }, [inArea]);

  const visible = useMemo(() => {
    const list = chapter === "all"
      ? [...inArea]
      : inArea.filter((piece) => piece.sourcePage === chapter || storedChapterId(piece) === chapter);
    list.sort((a, b) => {
      if (sort === "title") return a.title.localeCompare(b.title);
      if (sort === "oldest") return a.savedAt - b.savedAt;
      if (sort === "scanned") {
        const leftChapter = chapterNumber(a.sourcePage, a.title) ?? 0;
        const rightChapter = chapterNumber(b.sourcePage, b.title) ?? 0;
        if (leftChapter !== rightChapter) return leftChapter - rightChapter;
        const leftPage = pageIndex(a.title) ?? a.order;
        const rightPage = pageIndex(b.title) ?? b.order;
        return leftPage - rightPage || a.order - b.order;
      }
      return b.savedAt - a.savedAt;
    });
    return list;
  }, [chapter, inArea, sort]);

  const seen = useMemo(() => new Set(progress.seen), [progress.seen]);
  const library = useMemo(
    () => buildLibrary(cabinet.pieces, shelves, seen, UNSORTED_ID),
    [cabinet.pieces, shelves, seen],
  );
  const progressRef = useRef(progress);
  progressRef.current = progress;

  useEffect(() => {
    const node = gridRef.current;
    if (!node || layout !== "wall") return;
    const read = () => {
      const count = getComputedStyle(node).gridTemplateColumns.split(" ").filter(Boolean).length;
      if (count > 0) setCols(count);
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [layout, visible.length]);

  useEffect(() => {
    if (!wantScroll.current || !cursorId) return;
    wantScroll.current = false;
    const node = document.querySelector(`[data-piece="${CSS.escape(cursorId)}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [cursorId, visible]);

  useEffect(() => {
    if (layout !== "read" || !cursorId) return;
    const current = progressRef.current;
    if (current.seen.includes(cursorId) && current.history[0] === cursorId) return;
    const piece = cabinet.pieces.find((item) => item.id === cursorId);
    const next: Progress = {
      ...current,
      seen: current.seen.includes(cursorId) ? current.seen : [...current.seen, cursorId],
      history: [cursorId, ...current.history.filter((id) => id !== cursorId)].slice(0, 40),
      page: piece ? { ...current.page, [piece.shelfId]: cursorId } : current.page,
    };
    writeProgress(next);
    setProgress(next);
    const following = visible[visible.findIndex((item) => item.id === cursorId) + 1];
    const src = following ? pieceObjectUrl(following.id) : null;
    if (src) {
      const image = new Image();
      image.src = src;
    }
  }, [cabinet.pieces, cursorId, layout, visible]);

  const bytes = cabinet.pieces.reduce((sum, piece) => sum + piece.bytes, 0);
  const keptUrls = new Set(cabinet.pieces.map((piece) => piece.imageUrl));
  const openPiece = cabinet.pieces.find((piece) => piece.id === openId) ?? null;

  function remember(next: Progress) {
    writeProgress(next);
    setProgress(next);
  }

  async function gather(target = url) {
    const next = target.trim();
    if (!next) return;
    if (busy.current) {
      if (queueRef.current.at(-1) !== next) {
        queueRef.current.push(next);
        setQueueNote(`${queueRef.current.length} waiting`);
      }
      return;
    }
    busy.current = true;
    stopGather.current = false;
    setUrl(next);
    setGathering(true);
    setGatherNote("Reading page 1");
    setGatherHint("");
    setCredits(new Set());
    creditProbe.current.clear();
    setResult(null);
    setSelected(new Set());
    rejected.current = new Set();
    const failedPages: string[] = [];
    const knownImages = new Set(cabinet.pieces.map((piece) => piece.imageUrl).filter((key) => key.length > 0));
    try {
      const first = await gatherPage({ data: { url: next } });
      if (stopGather.current) return;
      const images: GatheredImage[] = [];
      const seenImages = new Set<string>();
      const offered = new Set<string>();
      const skippedNumbers: number[] = [];
      let pagesRead = 0;
      let leftover = false;
      const publish = (openKey?: string | null) => {
        const visible = images.filter((image) => !rejected.current.has(image.url));
        if (visible.length === 0) return;
        setLayout("wall");
        setResult({ ...first, images: visible, pagesRead, more: leftover });
        if (openKey) setOpenGather(openKey);
      };
      const take = (page: GatherResult) => {
        let added = 0;
        for (const image of page.images) {
          if (images.length >= MAX_PICTURES) return;
          if (!isChapterImage(image) || seenImages.has(image.url) || rejected.current.has(image.url)) continue;
          seenImages.add(image.url);
          images.push({ ...image, foundOn: page.pageUrl });
          added += 1;
        }
        if (added > 0) {
          const openKey = chapterId(page.pageUrl) || page.pageUrl;
          publish(opened ? null : openKey);
          opened = opened || openKey;
        }
      };
      let opened: string | null = null;
      const menu = chapterQueue(first.pageUrl, first.follow);
      const startNumber = chapterNumber(first.pageUrl);
      const list = (menu.length > 0 ? menu : [first.pageUrl]).filter((pageUrl) => {
        if (startNumber === null) return true;
        const number = chapterNumber(pageUrl);
        return number === null || number >= startNumber;
      });
      const startKey = canonicalPage(first.pageUrl);
      const prefetched = new Map<string, GatherResult>();
      let fileChain: Promise<unknown> = Promise.resolve();
      let filed = 0;
      for (let index = 0; index < list.length; index += 1) {
        if (stopGather.current || images.length >= MAX_PICTURES) {
          leftover = images.length >= MAX_PICTURES;
          break;
        }
        const pageUrl = list[index] ?? first.pageUrl;
        const number = chapterNumber(pageUrl);
        const label = number !== null ? `Chapter ${number}` : `Page ${index + 1}`;
        setGatherNote(label);
        setGatherHint(`${label}. ${index + 1} of ${list.length}.`);
        let page: GatherResult | null = null;
        for (let attempt = 0; attempt < 3 && !page; attempt += 1) {
          try {
            const key = canonicalPage(pageUrl);
            const ahead = attempt === 0 ? prefetched.get(key) : undefined;
            const read = ahead ? Promise.resolve(ahead) : key === startKey && attempt === 0 ? Promise.resolve(first) : gatherPage({ data: { url: pageUrl } });
            page = await Promise.race([
              read,
              new Promise<GatherResult>((_, reject) => setTimeout(() => reject(new Error("timed out")), 20000)),
            ]);
            prefetched.delete(key);
          } catch {
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
          }
        }
        if (!page) {
          failedPages.push(pageUrl);
          continue;
        }
        if (stopGather.current) break;
        const nextUrl = list[index + 1];
        if (nextUrl && canonicalPage(nextUrl) !== startKey && !prefetched.has(canonicalPage(nextUrl))) {
          void gatherPage({ data: { url: nextUrl } }).then((ahead) => {
            if (ahead) prefetched.set(canonicalPage(nextUrl), ahead);
          }).catch(() => undefined);
        }
        const added = page.images.filter((image) => !rejected.current.has(image.url));
        take({ ...page, images: added });
        pagesRead += 1;
        const batch = added.filter((image) => !knownImages.has(image.url));
        if (batch.length > 0) {
          fileChain = fileChain.then(async () => {
            let clean = batch;
            try {
              clean = await Promise.race([
                withoutCredits(batch),
                new Promise<GatheredImage[]>((resolve) => setTimeout(() => resolve(batch), 12000)),
              ]);
            } catch {
              clean = batch;
            }
            const keep = new Set(clean.map((image) => image.url));
            for (const image of batch) if (!keep.has(image.url)) rejected.current.add(image.url);
            for (let i = images.length - 1; i >= 0; i -= 1) {
              const image = images[i];
              if (image && rejected.current.has(image.url)) images.splice(i, 1);
            }
            publish(null);
            const fresh = batch.filter((image) => keep.has(image.url) && !knownImages.has(image.url));
            if (fresh.length === 0) return;
            const saved = await fileCorpus({ ...first, images: images.slice(), pagesRead, more: leftover }, fresh, true);
            for (const piece of saved) if (piece.imageUrl) knownImages.add(piece.imageUrl);
            filed += saved.length;
          });
        }

      }
      if (images.length === 0) {
        const hint = failedPages.length > 0 ? "Could not read that page." : "No pictures on that page.";
        setGatherHint(hint);
        toast.message(hint);
        return;
      }
      await fileChain;
      const skipped = failedPages.length > 0 ? ` Skipped ${failedPages.length}.` : "";
      const hint = `Saved ${filed} pictures from ${pagesRead} chapters.${skipped}`;
      setGatherHint(hint);
      toast.message(hint);
    } catch (error) {
      const hint = message(error, "Could not gather that page.");
      setGatherHint(hint);
      toast.error(hint);
    } finally {
      busy.current = false;
      setGathering(false);
      setGatherNote("");
      const queued = queueRef.current.shift();
      setQueueNote(queueRef.current.length > 0 ? `${queueRef.current.length} waiting` : "");
      if (queued && !stopGather.current) void gatherRef.current(queued);
    }
  }

  gatherRef.current = gather;

  async function fileCorpus(corpus: Corpus, images: GatheredImage[], quiet = false): Promise<Piece[]> {
    if (images.length === 0 || filing.current) return [];
    filing.current = true;
    setKeeping(true);
    const name = seriesTitle(corpus.title || corpus.host || "Series");
    let shelfId = UNSORTED_ID;
    let keptName = name;
    const saved: Piece[] = [];
    try {
      const named = shelves.find((shelf) => shelf.id === fileShelf);
      const useNamed = fileShelf !== NEW_COLLECTION && fileShelf !== UNSORTED_ID && named;
      if (useNamed && named) {
        shelfId = named.id;
        keptName = named.name;
      } else {
        const existing = shelves.find((shelf) => shelf.name.toLowerCase() === name.toLowerCase());
        shelfId = existing ? existing.id : (await addShelf(name)).id;
        keptName = existing?.name ?? name;
      }
      setFileShelf(shelfId);
      const tagsFor = (image: GatheredImage) => {
        const number = chapterNumber(image.foundOn || corpus.pageUrl, image.alt);
        const page = pageIndex(image.alt);
        const tags = [`series:${keptName}`];
        if (number !== null) tags.push(`chapter:${number}`);
        if (page !== null) tags.push(`page:${page}`);
        return tags;
      };
      let done = 0;
      let failed = 0;
      let trimmed = 0;
      let cursor = 0;
      const orderOf = new Map(
        images.map((image, index) => {
          const number = chapterNumber(image.foundOn || corpus.pageUrl, image.alt) ?? 0;
          const page = pageIndex(image.alt) ?? index + 1;
          return [image.url, number * 100_000 + page] as const;
        }),
      );
      const worker = async () => {
        while (cursor < images.length) {
          const index = cursor;
          const image = images[index];
          cursor += 1;
          if (!image) continue;
          try {
            const pulled = await pullImage(image.url);
            const bytes = new Uint8Array(await pulled.blob.arrayBuffer());
            const size = jpegSize(bytes);
            const edge = index === 0 || index === images.length - 1 || pageIndex(image.alt) === 1;
            if (rejected.current.has(image.url)) continue;
            if (size && isCreditInsert(size.width, size.height, image.alt)) continue;
            const piece = await addPiece({
              shelfId,
              title: image.alt || `Page ${String(pageIndex(image.alt) ?? index + 1).padStart(3, "0")}`,
              artist: corpus.credit,
              notes: "",
              tags: tagsFor(image),
              sourcePage: image.foundOn || corpus.pageUrl,
              imageUrl: image.url,
              host: corpus.host,
              width: size?.width ?? 0,
              height: size?.height ?? 0,
              mime: pulled.mime,
              blob: new Blob([bytes], { type: pulled.mime }),
              order: orderOf.get(image.url) ?? index,
            });
            saved.push(piece);
            done += 1;
          } catch {
            failed += 1;
          }
          const seen = done + failed;
          if (seen === images.length || seen % 8 === 0) setKeepProgress(`Filing ${seen} of ${images.length}`);
        }
      };
      const lanes = Math.min(KEEP_LANES, images.length);
      await Promise.all(Array.from({ length: lanes }, () => worker()));
      if (done > 0) {
        if (!quiet) {
          const lighter = trimmed > 0 ? ` ${formatBytes(trimmed)} trimmed off.` : "";
          toast.success(`Filed ${done} into ${keptName}.${lighter}`);
        }
        pendingChapter.current = chapterId(images[0]?.foundOn || corpus.pageUrl, images[0]?.alt || "") || images[0]?.foundOn || corpus.pageUrl;
        setSort("scanned");
        setPagesOpen(true);
        setLayout("wall");
        setView({ kind: "shelf", id: shelfId });
        setPicking(true);
      }
      if (failed > 0 && !quiet) toast.error(`${failed} picture${failed === 1 ? "" : "s"} could not be kept.`);
      return saved;
    } catch (error) {
      toast.error(message(error, "Could not open a shelf for this page."));
      return [];
    } finally {
      filing.current = false;
      setKeeping(false);
      setKeepProgress("");
    }
  }

  async function saveChaptersPdf(groups: { key: string; number: number | null; images: { url: string; alt: string }[] }[]) {
    const chosen = groups.filter((group) => pdfChapters.has(group.key));
    if (chosen.length === 0 || makingPdf) return;
    setMakingPdf(true);
    try {
      const ordered = [...chosen].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
      const pages: { bytes: Uint8Array; mime: string }[] = [];
      for (const group of ordered) {
        const images = [...group.images].sort((a, b) => (pageIndex(a.alt) ?? 0) - (pageIndex(b.alt) ?? 0));
        for (const image of images) {
          const piece = cabinet.pieces.find((item) => item.imageUrl === image.url);
          const stored = piece ? pieceBlob(piece.id) : null;
          const blob = stored ?? (await pullImage(image.url)).blob;
          pages.push({ bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || "image/jpeg" });
        }
      }
      if (pages.length === 0) {
        toast.message("Those chapters have no pages.");
        return;
      }
      const pdf = await chapterPdf(pages);
      const from = ordered[0]?.number;
      const to = ordered.at(-1)?.number;
      const name = from && to ? `chapters-${from}-${to}.pdf` : "chapters.pdf";
      await fileSave(pdf, { fileName: name, extensions: [".pdf"], mimeTypes: ["application/pdf"] });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      toast.error(message(error, "Could not make that PDF."));
    } finally {
      setMakingPdf(false);
    }
  }

  async function keepSelected(chosen?: Set<string>, andSave = false) {
    if (!result || keeping) return;
    const pick = chosen ?? selected;
    const images = result.images.filter((image) => pick.has(image.url) && !keptUrls.has(image.url) && !credits.has(image.url));
    if (images.length === 0) {
      toast.message(images.length === 0 ? "Nothing is selected." : "Those pictures are already in the cabinet.");
      return;
    }
    const saved = await fileCorpus(result, images);
    if (andSave && saved.length > 0) sendOut(saved);
  }

  async function importFiles(files: File[]) {
    const accepted = files.filter((file) => LOCAL_TYPES.has(file.type) && file.size <= 12 * 1024 * 1024);
    const skipped = files.length - accepted.length;
    if (accepted.length === 0) {
      toast.error(skipped ? "Those files were skipped. Use JPEG, PNG, GIF, WebP, AVIF, or BMP under 12 MB." : "No pictures in that drop.");
      return;
    }
    let done = 0;
    let trimmed = 0;
    const base = nextOrder(fileShelf);
    for (const [index, file] of accepted.entries()) {
      try {
        const fitted = await fitPicture(file, file.type);
        trimmed += Math.max(0, file.size - fitted.blob.size);
        await addPiece({
          shelfId: fileShelf,
          title: fileTitle(file.name) || "Untitled",
          artist: "",
          notes: "",
          tags: [],
          sourcePage: "",
          imageUrl: "",
          host: "This device",
          width: fitted.width,
          height: fitted.height,
          mime: fitted.mime,
          blob: fitted.blob,
          order: base + index,
        });
        done += 1;
      } catch (error) {
        toast.error(message(error, "Could not file that picture."));
      }
    }
    if (done > 0) {
      const lighter = trimmed > 0 ? ` ${formatBytes(trimmed)} trimmed off.` : "";
      toast.success(`Filed ${done} on ${shelfNameOf(fileShelf)}.${lighter}`);
      setView({ kind: "shelf", id: fileShelf });
    }
    if (skipped > 0) toast.error(`${skipped} file${skipped === 1 ? "" : "s"} skipped.`);
  }

  function openSave(files: NamedFile[], label: string) {
    setHandoff({ label, files });
    if (window.parent === window) return;
    const popup = window.open(appPath("/save"), "vitrine-save", "popup,width=440,height=720");
    if (!popup) {
      toast.error("The browser blocked the save window. Pack a zip on this page.");
      return;
    }
    if (saveListener.current) window.removeEventListener("message", saveListener.current);
    const send = () => {
      popup.postMessage({ channel: SAVE_CHANNEL, type: "files", label, files }, window.location.origin);
    };
    send();
    const onMessage = (event: MessageEvent) => {
      if (event.source !== popup) return;
      if (event.origin !== window.location.origin) return;
      if (!isSaveReady(event.data)) return;
      send();
    };
    saveListener.current = onMessage;
    window.addEventListener("message", onMessage);
  }

  function archiveFiles(list: Piece[], fallback: string): NamedFile[] {
    const groups = new Map<string, Piece[]>();
    for (const piece of list) {
      const key = `${piece.shelfId}\n${piece.sourcePage || piece.id}`;
      const group = groups.get(key);
      if (group) group.push(piece);
      else groups.set(key, [piece]);
    }
    const files: NamedFile[] = [];
    for (const [key, group] of groups) {
      const ordered = [...group].sort((a, b) => a.order - b.order || a.savedAt - b.savedAt);
      const source = key.split("\n").slice(1).join("\n");
      const series = shelfNameOf(ordered[0]?.shelfId ?? "") || fallback;
      const number = chapterNumber(source, ordered[0]?.title ?? "");
      const folder = chapterFolder(number, chapterLabel(source));
      ordered.forEach((piece, index) => {
        const blob = pieceBlob(piece.id);
        if (!blob) return;
        files.push({ name: archivePath(series, folder, pageFile(index, piece.mime)), blob });
      });
      const cover = ordered[0];
      if (!cover) continue;
      const xml = comicInfo({
        series,
        number,
        title: folder,
        pageCount: ordered.length,
        web: source,
        pageWidth: cover.width,
        pageHeight: cover.height,
      });
      files.push({
        name: archivePath(series, folder, "ComicInfo.xml"),
        blob: new Blob([xml], { type: "application/xml" }),
      });
    }
    return files;
  }

  function sendOut(list = picking && picked.size > 0 ? visible.filter((piece) => picked.has(piece.id)) : visible) {
    if (list.length === 0) return;
    const files = archiveFiles(list, "Vitrine");
    if (files.length === 0) {
      toast.error("Those pictures are not in this browser anymore.");
      return;
    }
    const exported = new Set(progress.exported);
    for (const piece of list) exported.add(piece.id);
    remember({ ...progress, exported: [...exported] });
    const label = activeShelf?.name || (chapter !== "all" ? chapterLabel(chapter) : "Vitrine");
    openSave(files, label);
  }

  async function createShelf(event: FormEvent) {
    event.preventDefault();
    try {
      const shelf = await addShelf(shelfName);
      setShelfName("");
      setView({ kind: "shelf", id: shelf.id });
      setFileShelf(shelf.id);
    } catch (error) {
      toast.error(message(error, "Could not add that shelf."));
    }
  }

  function markPiece(id: string, range: boolean) {
    const index = visible.findIndex((piece) => piece.id === id);
    if (index < 0) return;
    setCursorId(id);
    setPicking(true);
    if (range && anchor.current !== null) {
      const start = Math.min(anchor.current, index);
      const end = Math.max(anchor.current, index);
      setPicked(new Set(visible.slice(start, end + 1).map((piece) => piece.id)));
      return;
    }
    anchor.current = index;
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function fileOnShelf(id: string, shelfId: string) {
    void movePieces([id], shelfId)
      .then(() => toast.success(`Moved to ${shelfNameOf(shelfId)}.`))
      .catch((error: unknown) => toast.error(message(error, "Could not move that picture.")));
  }

  function stepPiece(delta: number) {
    const index = visible.findIndex((piece) => piece.id === (openId || cursorId));
    const next = visible[index + delta];
    if (!next) return;
    setCursorId(next.id);
    setOpenId(next.id);
  }

  function showChapter(shelfId: string, sourcePage: string) {
    pendingChapter.current = sourcePage || null;
    setChapter(sourcePage || "all");
    setPagesOpen(true);
    setLayout("wall");
    setPicking(true);
    setPicked(new Set());
    setView(shelfId === UNSORTED_ID ? { kind: "all" } : { kind: "shelf", id: shelfId });
  }

  function openAt(piece: { id: string; shelfId: string; sourcePage: string }) {
    pendingChapter.current = piece.sourcePage || null;
    setCursorId(piece.id);
    setLayout("read");
    setView(piece.shelfId === UNSORTED_ID ? { kind: "all" } : { kind: "shelf", id: piece.shelfId });
  }

  const continuePiece = (() => {
    for (const id of progress.history) {
      const piece = cabinet.pieces.find((item) => item.id === id);
      if (piece) return piece;
    }
    for (const series of library) {
      for (const item of series.chapters) {
        const unread = item.pieces.find((piece) => !seen.has(piece.id));
        if (unread) return cabinet.pieces.find((piece) => piece.id === unread.id) ?? null;
      }
    }
    return null;
  })();

  const activeShelf = view.kind === "shelf" ? cabinet.shelves.find((shelf) => shelf.id === view.id) : null;

  const places: View[] = [{ kind: "all" }, ...shelves.map((shelf): View => ({ kind: "shelf", id: shelf.id }))];
  const sorts: Sort[] = ["scanned", "newest", "oldest", "title"];

  function plant(index: number, extend: boolean) {
    if (visible.length === 0 || index < 0) return;
    const piece = visible[index];
    if (!piece) return;
    setCursorId(piece.id);
    wantScroll.current = true;
    if (openId) setOpenId(piece.id);
    if (!extend) {
      anchor.current = index;
      return;
    }
    setPicking(true);
    const from = anchor.current ?? index;
    const start = Math.min(from, index);
    const end = Math.max(from, index);
    setPicked(new Set(visible.slice(start, end + 1).map((item) => item.id)));
  }

  function step(dir: MoveDir, extend: boolean) {
    const index = visible.findIndex((piece) => piece.id === cursorId);
    const page = Math.max(8, (layout === "index" ? 1 : cols) * 3);
    plant(moveIndex(index, visible.length, dir, layout === "index" ? 1 : cols, page), extend);
  }

  function cyclePlace(delta: number) {
    if (places.length === 0) return;
    const index = places.findIndex((place) => (place.kind === "all" ? view.kind === "all" : view.kind === "shelf" && place.kind === "shelf" && view.id === place.id));
    const start = index < 0 ? 0 : index;
    const next = places[(start + delta + places.length) % places.length];
    if (next) setView(next);
  }

  function cycleChapter(delta: number) {
    const urls = ["all", ...chapters.map((item) => item.url)];
    if (urls.length <= 1) return;
    const index = Math.max(0, urls.indexOf(chapter));
    setChapter(urls[(index + delta + urls.length) % urls.length] ?? "all");
  }

  async function removeMarked() {
    const ids = picked.size > 0 ? [...picked] : cursorId ? [cursorId] : [];
    if (ids.length === 0) {
      toast.message("Nothing to remove.");
      return;
    }
    const rows: { piece: Piece; blob: Blob }[] = [];
    for (const id of ids) {
      const piece = cabinet.pieces.find((item) => item.id === id);
      const blob = pieceBlob(id);
      if (piece && blob) rows.push({ piece, blob });
    }
    for (const id of ids) await removePiece(id);
    if (rows.length > 0) {
      undoStack.current.push(rows);
      setUndoCount(undoStack.current.length);
    }
    setPicked(new Set());
    if (cursorId && ids.includes(cursorId)) setCursorId(null);
    if (openId && ids.includes(openId)) setOpenId(null);
    toast.success(`Removed ${ids.length}. Undo puts ${ids.length === 1 ? "it" : "them"} back.`);
  }

  async function copyCurrent(kind: "title" | "picture") {
    const piece = cabinet.pieces.find((item) => item.id === (openId || cursorId)) ?? visible[0];
    if (!piece) {
      toast.message("No picture to copy.");
      return;
    }
    try {
      if (kind === "title") {
        await navigator.clipboard.writeText(piece.title);
        toast.success("Copied the title.");
        return;
      }
      const blob = pieceBlob(piece.id);
      if (!blob || typeof ClipboardItem === "undefined") {
        await navigator.clipboard.writeText(piece.title);
        toast.success("Copied the title. This browser would not take the picture.");
        return;
      }
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
      toast.success("Copied the picture.");
    } catch {
      toast.error("The browser refused the clipboard.");
    }
  }

  act.current = (command, target) => {
    if (keysOpen && command.id !== "close" && command.id !== "help") return;
    if (command.id === "close") {
      if (isEditableTarget(target)) {
        if (target instanceof HTMLElement) target.blur();
        return;
      }
      if (keysOpen) {
        setKeysOpen(false);
        return;
      }
      if (openId) {
        setOpenId(null);
        return;
      }
      if (renaming) {
        setRenaming(false);
        return;
      }
      if (query) {
        setQuery("");
        return;
      }
      if (picking) {
        setPicking(false);
        setPicked(new Set());
        return;
      }
      setCursorId(null);
      return;
    }
    if (command.id === "help") {
      setKeysOpen((open) => !open);
      return;
    }
    if (command.id === "next" || command.id === "extendNext") {
      step("next", command.id === "extendNext");
      return;
    }
    if (command.id === "prev" || command.id === "extendPrev") {
      step("prev", command.id === "extendPrev");
      return;
    }
    if (command.id === "down" || command.id === "extendDown") {
      step("down", command.id === "extendDown");
      return;
    }
    if (command.id === "up" || command.id === "extendUp") {
      step("up", command.id === "extendUp");
      return;
    }
    if (command.id === "first" || command.id === "last" || command.id === "pageDown" || command.id === "pageUp") {
      step(command.id, false);
      return;
    }
    if (command.id === "open" || command.id === "inspector") {
      if (command.id === "inspector" && openId) {
        setOpenId(null);
        return;
      }
      const id = cursorId || visible[0]?.id;
      if (!id) return;
      setCursorId(id);
      setOpenId(id);
      return;
    }
    if (command.id === "mark") {
      const id = cursorId || visible[0]?.id;
      if (!id) return;
      setCursorId(id);
      setPicking(true);
      setPicked((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }
    if (command.id === "selectAll") {
      setPicking(true);
      setPicked(new Set(visible.map((piece) => piece.id)));
      return;
    }
    if (command.id === "clearMarks") {
      setPicking(false);
      setPicked(new Set());
      return;
    }
    if (command.id === "remove") {
      void removeMarked();
      return;
    }
    if (command.id === "undo") {
      const rows = undoStack.current.pop();
      setUndoCount(undoStack.current.length);
      if (!rows || rows.length === 0) {
        toast.message("Nothing to undo.");
        return;
      }
      void restorePieces(rows)
        .then(() => toast.success(`Restored ${rows.length}.`))
        .catch((error: unknown) => toast.error(message(error, "Could not restore those pictures.")));
      return;
    }
    if (command.id === "search" || command.id === "find") {
      focusVisible(["search"]);
      return;
    }
    if (command.id === "address" || command.id === "gather") {
      if (command.id === "address") {
        setShowGather(true);
        requestAnimationFrame(() => focusVisible(["page-url"]));
        return;
      }
      void gather();
      return;
    }
    if (command.id === "nextChapter") {
      cycleChapter(1);
      return;
    }
    if (command.id === "prevChapter") {
      cycleChapter(-1);
      return;
    }
    if (command.id === "allChapters") {
      setChapter("all");
      return;
    }
    if (command.id === "layout") {
      setLayout((current) => (current === "wall" ? "index" : "wall"));
      return;
    }
    if (command.id === "sort") {
      setSort((current) => sorts[(sorts.indexOf(current) + 1) % sorts.length] ?? "scanned");
      return;
    }
    if (command.id === "newShelf") {
      focusVisible(["new-shelf-mobile", "new-shelf"]);
      return;
    }
    if (command.id === "rename") {
      if (!activeShelf || activeShelf.id === UNSORTED_ID) {
        toast.message("Open a shelf to rename it.");
        return;
      }
      setRenameValue(activeShelf.name);
      setRenaming(true);
      requestAnimationFrame(() => {
        const fields = [...document.querySelectorAll<HTMLElement>("[data-rename]")];
        fields.find((field) => field.getClientRects().length > 0)?.focus();
      });
      return;
    }
    if (command.id === "export") {
      sendOut();
      return;
    }
    if (command.id === "addFiles") {
      fileRef.current?.click();
      return;
    }
    if (command.id === "nextShelf") {
      cyclePlace(1);
      return;
    }
    if (command.id === "prevShelf") {
      cyclePlace(-1);
      return;
    }
    if (command.id === "shelf") {
      const shelf = shelves[(command.shelf ?? 1) - 1];
      if (!shelf) {
        toast.message("No shelf in that slot.");
        return;
      }
      setView({ kind: "shelf", id: shelf.id });
      return;
    }
    if (command.id === "tag") {
      setPicking(true);
      requestAnimationFrame(() => focusVisible(["bulk-tag"]));
      return;
    }
    if (command.id === "move") {
      setPicking(true);
      requestAnimationFrame(() => focusVisible(["bulk-shelf"]));
      return;
    }
    if (command.id === "copyTitle") {
      void copyCurrent("title");
      return;
    }
    if (command.id === "copyPicture") {
      void copyCurrent("picture");
      return;
    }
    if (command.id === "keep") {
      if (!result || selected.size === 0) {
        toast.message("Check pictures from the gather first.");
        return;
      }
      void keepSelected();
      return;
    }
    if (command.id === "selectNew") {
      if (!result) {
        toast.message("Gather a page first.");
        return;
      }
      setSelected(new Set(result.images.filter((image) => !keptUrls.has(image.url)).map((image) => image.url)));
      return;
    }
    if (command.id === "scroll") {
      if (!cursorId) {
        plant(0, false);
        return;
      }
      wantScroll.current = true;
      document.querySelector(`[data-piece="${CSS.escape(cursorId)}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (command.id === "allPieces") {
      setView({ kind: "all" });
      return;
    }
    if (command.id === "unsorted") {
      setView({ kind: "shelf", id: UNSORTED_ID });
      return;
    }
    if (command.id === "captions") {
      setCaptions((on) => !on);
      return;
    }
    if (command.id === "gatherPanel") {
      setShowGather((on) => !on);
      return;
    }
    if (command.id === "focusShelves") {
      const root = [document.getElementById("shelf-nav"), document.getElementById("shelf-chips")].find(
        (node) => node && node.getClientRects().length > 0,
      );
      root?.querySelector("button")?.focus();
    }
  };

  const reading = layout === "read" && visible.length > 0;
  const libraryOwnsView = library.length > 0 && query.trim() === "" && view.kind !== "tag";
  const showPageTools = !reading && cabinet.pieces.length > 0 && !libraryOwnsView && (pagesOpen || library.length === 0);
  const gatherGroups = useMemo(() => {
    if (!result) return [];
    const order: string[] = [];
    const map = new Map<string, GatheredImage[]>();
    for (const image of result.images) {
      const page = image.foundOn || result.pageUrl;
      const key = chapterId(page, image.alt) || page;
      const list = map.get(key);
      if (list) list.push(image);
      else {
        map.set(key, [image]);
        order.push(key);
      }
    }
    return order
      .map((key) => {
        const images = [...(map.get(key) ?? [])].sort((a, b) => (pageIndex(a.alt) ?? 0) - (pageIndex(b.alt) ?? 0));
        return { key, images, number: chapterNumber(images[0]?.foundOn || key, images[0]?.alt ?? "") };
      })
      .sort((a, b) => {
        if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
        if (a.number !== null) return -1;
        if (b.number !== null) return 1;
        return 0;
      });
  }, [result]);

  useEffect(() => {
    if (!result) return;
  }, [result]);

  return (
    <div className="flex h-dvh flex-col bg-bg text-fg">
      <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-line px-4 md:px-6">
        <p className="font-display text-xl leading-none">Vitrine</p>
        <div className="flex items-center gap-4">
          {cabinet.pieces.length > 0 ? (
            <p className="text-sm text-muted tabular-nums">
              {cabinet.pieces.length} pages{bytes > 0 ? ` · ${formatBytes(bytes)}` : ""}
            </p>
          ) : null}
          <button type="button" className="text-sm text-muted" onClick={() => setKeysOpen(true)}>
            Keys
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside id="shelf-nav" className="hidden">
          <ShelfNav
            view={view}
            shelves={shelves}
            pieces={cabinet.pieces}
            hosts={hosts}
            tags={tags}
            onView={setView}
            onFile={fileOnShelf}
          />
          <form onSubmit={(event) => void createShelf(event)} className="flex gap-2">
            <label className="sr-only" htmlFor="new-shelf">New shelf</label>
            <input
              id="new-shelf"
              value={shelfName}
              onChange={(event) => setShelfName(event.target.value)}
              placeholder="New shelf"
              className="h-11 min-w-0 flex-1 rounded-md border border-line bg-bg px-3 text-sm text-fg placeholder:text-muted"
            />
            <Button type="submit" tone="quiet" className="px-3" aria-label="Add shelf">
              <Plus className="size-4" />
            </Button>
          </form>
          {activeShelf && activeShelf.id !== UNSORTED_ID ? (
            <div className="flex flex-col gap-2">
              {renaming ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void renameShelf(activeShelf.id, renameValue)
                      .then(() => setRenaming(false))
                      .catch((error: unknown) => toast.error(message(error, "Could not rename that shelf.")));
                  }}
                  className="flex gap-2"
                >
                  <input
                    value={renameValue}
                    data-rename=""
                    onChange={(event) => setRenameValue(event.target.value)}
                    className="h-11 min-w-0 flex-1 rounded-md border border-line bg-bg px-3 text-sm"
                    aria-label="Shelf name"
                  />
                  <Button type="submit" tone="quiet" className="px-3">Save</Button>
                </form>
              ) : (
                <div className="flex gap-2">
                  <Button
                    tone="quiet"
                    className="flex-1"
                    onClick={() => {
                      setRenameValue(activeShelf.name);
                      setRenaming(true);
                    }}
                  >
                    Rename
                  </Button>
                  <Button
                    tone="quiet"
                    className="flex-1"
                    onClick={() => {
                      void removeShelf(activeShelf.id).then(() => setView({ kind: "all" }));
                    }}
                  >
                    Remove
                  </Button>
                </div>
              )}
              <p className="text-xs text-muted">Removing a shelf returns its pictures to Unsorted.</p>
            </div>
          ) : null}
        </aside>

        <main
          className="relative min-w-0 flex-1 overflow-y-auto"
          onDragEnter={(event) => {
            event.preventDefault();
            dragDepth.current += 1;
            setDragOver(true);
          }}
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={() => {
            dragDepth.current -= 1;
            if (dragDepth.current <= 0) {
              dragDepth.current = 0;
              setDragOver(false);
            }
          }}
          onDrop={(event) => {
            event.preventDefault();
            dragDepth.current = 0;
            setDragOver(false);
            const files = [...event.dataTransfer.files];
            if (files.length > 0) {
              void importFiles(files);
              return;
            }
            const dropped = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
            if (dropped.trim()) void gather(dropped.trim());
          }}
        >
          <div className="flex flex-col gap-5 px-4 py-4 md:px-6 md:py-6">
            <div className={reading ? "hidden" : "sticky top-0 z-10 -mx-4 border-b border-line bg-bg px-4 pb-3 md:-mx-6 md:px-6"}>
            {showGather && !reading ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void gather();
              }}
              className="flex flex-col gap-3"
            >
              <label className="sr-only" htmlFor="page-url">Public page or image address</label>
              <input
                id="page-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="Chapter address"
                inputMode="url"
                className="h-11 w-full rounded-md border border-line bg-surface px-3 text-base text-fg placeholder:text-muted"
              />
              <div className="flex gap-2">
                <input
                  type="submit"
                  value={gathering || keeping ? gatherNote || "Importing" : "Import"}
                  className="h-11 min-w-0 flex-1 cursor-pointer rounded-md bg-brass px-4 text-sm font-medium text-on-accent"
                />
                {gathering ? (
                  <Button
                    type="button"
                    tone="quiet"
                    onClick={() => {
                      stopGather.current = true;
                      queueRef.current = [];
                      setQueueNote("");
                    }}
                  >
                    Stop
                  </Button>
                ) : null}
                <Button
                  type="button"
                  tone="quiet"
                  onClick={() => {
                    stopGather.current = true;
                    void clearAllPieces();
                    setResult(null);
                    setSelected(new Set());
                    setPdfChapters(new Set());
                    toast.message("Cleared every chapter.");
                  }}
                >
                  Clear all
                </Button>
                <Button type="button" tone="quiet" onClick={() => fileRef.current?.click()}>
                  <ImagePlus className="size-4" />
                  Files
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/jpeg,image/png,image/gif,image/webp,image/avif,image/bmp"
                  multiple
                  className="sr-only"
                  onChange={(event) => {
                    const files = [...(event.target.files ?? [])];
                    event.target.value = "";
                    if (files.length) void importFiles(files);
                  }}
                />
              </div>
              <p className="text-sm text-muted">
                Import files this chapter and every later chapter. Open a chapter to delete pages.
                {cabinet.pieces.length === 0 ? " Pictures stay in this preview until you save them." : ""}
                {queueNote ? ` ${queueNote}.` : ""}
              </p>
              {gatherHint ? <p className="text-sm">{gatherHint}</p> : null}
            </form>
            ) : !reading ? (
              <button type="button" className="h-11 self-start text-sm text-brass" onClick={() => setShowGather(true)}>
                Show gather
              </button>
            ) : null}
            </div>
            {library.length > 0 && !reading && !result ? (
              <section className="flex flex-col gap-8">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {continuePiece ? <Button onClick={() => openAt(continuePiece)}>Continue</Button> : <span />}
                  <div className="flex flex-wrap gap-2">
                    <Button tone={pagesOpen ? "primary" : "quiet"} onClick={() => setPagesOpen((on) => !on)}>
                      {pagesOpen ? "Hide pages" : "Pages"}
                    </Button>
                    <Button tone="quiet" onClick={() => sendOut(cabinet.pieces)}>
                      <FolderOutput className="size-4" />
                      Save library
                    </Button>
                    <Button
                      tone="quiet"
                      disabled={makingPdf || !library.some((series) => series.chapters.some((item) => pdfChapters.has(item.key)))}
                      onClick={() => void saveChaptersPdf(library.flatMap((series) => series.chapters.map((item) => ({
                        key: item.key,
                        number: item.number,
                        images: item.pieces.map((piece) => ({ url: cabinet.pieces.find((row) => row.id === piece.id)?.imageUrl || "", alt: piece.title })),
                      }))))}
                    >
                      {makingPdf ? "Making PDF" : "PDF"}
                    </Button>
                  </div>
                </div>
                {library.map((series) => (
                  <div key={series.shelfId} className="flex flex-col">
                    <div className="flex items-baseline justify-between gap-3 border-b border-line pb-2">
                      <h2 className="font-display text-2xl">{series.name}</h2>
                      <p className="text-sm text-muted">
                        {series.unread > 0 ? `${series.unread} unread` : "Read"}
                        {series.gaps.length > 0 ? ` · missing ${series.gaps.join(", ")}` : ""}
                      </p>
                    </div>
                    <ul>
                      {series.chapters.map((item) => {
                        const open = item.pieces.find((piece) => !seen.has(piece.id)) ?? item.pieces[0];
                        const openHere = chapter === item.track || chapter === item.sourcePage;
                        const chosen = item.pieces.filter((piece) => picked.has(piece.id)).length;
                        return (
                          <li key={item.key} className="border-b border-line">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                aria-pressed={pdfChapters.has(item.key)}
                                aria-label={pdfChapters.has(item.key) ? "Remove chapter from PDF" : "Add chapter to PDF"}
                                className={`flex size-11 shrink-0 items-center justify-center rounded-md border ${pdfChapters.has(item.key) ? "border-brass bg-brass text-on-accent" : "border-line"}`}
                                onClick={() => {
                                  setPdfChapters((current) => {
                                    const next = new Set(current);
                                    if (next.has(item.key)) next.delete(item.key);
                                    else next.add(item.key);
                                    return next;
                                  });
                                }}
                              >
                                <span className={`size-3 rounded-sm border ${pdfChapters.has(item.key) ? "border-ink bg-ink" : "border-muted"}`} />
                              </button>
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-baseline justify-between gap-3 py-3 text-left"
                                aria-expanded={openHere}
                                onClick={() => {
                                  if (openHere) {
                                    setChapter("all");
                                    setPagesOpen(false);
                                    setPicked(new Set());
                                    return;
                                  }
                                  showChapter(item.shelfId, item.track);
                                }}
                              >
                                <span>{item.number !== null ? `Chapter ${item.number}` : item.label}</span>
                                <span className="text-sm text-muted tabular-nums">
                                  {item.pieces.length} pages{item.unread > 0 ? ` · ${item.unread} left` : ""}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="h-11 shrink-0 px-2 text-sm text-muted"
                                onClick={() => {
                                  const piece = open ? cabinet.pieces.find((row) => row.id === open.id) : null;
                                  if (piece) openAt(piece);
                                }}
                              >
                                Read
                              </button>
                              <button
                                type="button"
                                className="h-11 shrink-0 px-2 text-sm"
                                onClick={() => {
                                  const wanted = new Set(item.pieces.map((piece) => piece.id));
                                  sendOut(cabinet.pieces.filter((piece) => wanted.has(piece.id)));
                                }}
                              >
                                Save
                              </button>
                            </div>
                            {openHere ? (
                              <div className="flex flex-col gap-3 pb-3">
                                <div className="flex flex-wrap gap-2">
                                  <Button
                                    tone="danger"
                                    disabled={chosen === 0}
                                    onClick={() => void removeMarked()}
                                  >
                                    {chosen > 0 ? `Delete ${chosen}` : "Delete"}
                                  </Button>
                                  <button
                                    type="button"
                                    className="h-11 px-2 text-sm text-muted"
                                    onClick={() => setPicked(new Set(item.pieces.map((piece) => piece.id)))}
                                  >
                                    Select pages
                                  </button>
                                  <button type="button" className="h-11 px-2 text-sm text-muted" onClick={() => setPicked(new Set())}>
                                    Clear
                                  </button>
                                </div>
                                <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6">
                                  {item.pieces.map((piece, index) => {
                                    const on = picked.has(piece.id);
                                    const src = pieceObjectUrl(piece.id);
                                    return (
                                      <button
                                        key={piece.id}
                                        type="button"
                                        data-piece={piece.id}
                                        aria-pressed={on}
                                        onClick={() => {
                                          setPicking(true);
                                          setCursorId(piece.id);
                                          setPicked((current) => {
                                            const next = new Set(current);
                                            if (next.has(piece.id)) next.delete(piece.id);
                                            else next.add(piece.id);
                                            return next;
                                          });
                                        }}
                                        className={`overflow-hidden rounded-md border bg-bg text-left ${on ? "border-brass" : "border-line"}`}
                                      >
                                        {src ? <img src={src} alt="" className="aspect-[3/4] w-full object-contain" /> : <span className="block aspect-[3/4] bg-raised" />}
                                        <span className="block truncate px-2 py-2 text-xs text-muted">{on ? "Selected" : `Page ${index + 1}`}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </section>
            ) : null}
            <div className="hidden">
              <div id="shelf-chips" className="flex gap-2 overflow-x-auto">
                <Chip active={view.kind === "all"} onClick={() => setView({ kind: "all" })}>
                  All {cabinet.pieces.length}
                </Chip>
                {shelves.map((shelf) => (
                  <Chip
                    key={shelf.id}
                    active={view.kind === "shelf" && view.id === shelf.id}
                    onClick={() => setView({ kind: "shelf", id: shelf.id })}
                    onFile={(id) => fileOnShelf(id, shelf.id)}
                  >
                    {shelf.name}
                  </Chip>
                ))}
                {tags.map((tag) => (
                  <Chip
                    key={tag.label}
                    active={view.kind === "tag" && view.tag.toLowerCase() === tag.label.toLowerCase()}
                    onClick={() => setView({ kind: "tag", tag: tag.label })}
                  >
                    {tag.label}
                  </Chip>
                ))}
              </div>
              <form onSubmit={(event) => void createShelf(event)} className="flex gap-2">
                <label className="sr-only" htmlFor="new-shelf-mobile">New shelf</label>
                <input
                  id="new-shelf-mobile"
                  value={shelfName}
                  onChange={(event) => setShelfName(event.target.value)}
                  placeholder="New shelf"
                  className="h-11 min-w-0 flex-1 rounded-md border border-line bg-bg px-3 text-sm placeholder:text-muted"
                />
                <Button type="submit" tone="quiet" className="px-3" aria-label="Add shelf">
                  <Plus className="size-4" />
                </Button>
              </form>
              {activeShelf && activeShelf.id !== UNSORTED_ID ? (
                renaming ? (
                  <form
                    className="flex gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void renameShelf(activeShelf.id, renameValue)
                        .then(() => setRenaming(false))
                        .catch((error: unknown) => toast.error(message(error, "Could not rename that shelf.")));
                    }}
                  >
                    <input
                      value={renameValue}
                      data-rename=""
                      onChange={(event) => setRenameValue(event.target.value)}
                      aria-label="Shelf name"
                      className="h-11 min-w-0 flex-1 rounded-md border border-line bg-bg px-3 text-sm"
                    />
                    <Button type="submit" tone="quiet" className="px-3">Save</Button>
                  </form>
                ) : (
                  <div className="flex gap-2">
                    <Button
                      tone="quiet"
                      className="flex-1"
                      onClick={() => {
                        setRenameValue(activeShelf.name);
                        setRenaming(true);
                      }}
                    >
                      Rename
                    </Button>
                    <Button
                      tone="quiet"
                      className="flex-1"
                      onClick={() => {
                        void removeShelf(activeShelf.id).then(() => setView({ kind: "all" }));
                      }}
                    >
                      Remove shelf
                    </Button>
                  </div>
                )
              ) : null}
            </div>


            {result && !reading ? (
              <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3 md:p-4">
                <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
                  <div className="min-w-0">
                    <h2 className="truncate font-display text-xl">{result.title}</h2>
                    <p className="text-sm text-muted">
                      {result.host}
                      {" · "}
                      <span className="tabular-nums">{result.images.length}</span> pictures
                      {result.pagesRead > 1 ? (
                        <>
                          {" · "}
                          <span className="tabular-nums">{result.pagesRead}</span> pages
                        </>
                      ) : null}
                    </p>
                    {result.more ? (
                      <p className="text-sm text-muted">Stopped at the limit. Paste a later page to continue that section.</p>
                    ) : null}
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label className="flex items-center gap-2 text-sm text-muted">
                      File onto
                      <select
                        value={fileShelf}
                        onChange={(event) => setFileShelf(event.target.value)}
                        className="h-11 rounded-md border border-line bg-bg px-3 text-base text-fg"
                      >
                        <option value={NEW_COLLECTION}>New shelf from this page</option>
                        {shelves.map((shelf) => (
                          <option key={shelf.id} value={shelf.id}>{shelf.name}</option>
                        ))}
                      </select>
                    </label>
                    <Button onClick={() => void keepSelected()} disabled={keeping || selected.size === 0}>
                      {keeping ? <Loader2 className="size-4 motion-safe:animate-spin" /> : null}
                      {keeping ? keepProgress || "Keeping" : `Keep ${selected.size}`}
                    </Button>
                    <Button
                      tone="quiet"
                      disabled={keeping || selected.size === 0}
                      onClick={() => void keepSelected(undefined, true)}
                    >
                      Save selected
                    </Button>
                    <Button
                      tone="quiet"
                      disabled={keeping || result.images.every((image) => keptUrls.has(image.url))}
                      onClick={() => void keepSelected(new Set(result.images.map((image) => image.url)))}
                    >
                      Keep all new
                    </Button>
                  </div>
                </div>
                <div className="flex gap-3 text-sm">
                  <button
                    type="button"
                    className="text-brass"
                    onClick={() => setSelected(new Set(result.images.filter((image) => !keptUrls.has(image.url) && !credits.has(image.url)).map((image) => image.url)))}
                  >
                    Select new
                  </button>
                  <button type="button" className="text-muted" onClick={() => setSelected(new Set())}>
                    Clear
                  </button>
                  <button
                    type="button"
                    disabled={makingPdf || !gatherGroups.some((group) => pdfChapters.has(group.key))}
                    className="text-brass disabled:text-muted"
                    onClick={() => void saveChaptersPdf(gatherGroups)}
                  >
                    {makingPdf ? "Making PDF" : "PDF"}
                  </button>
                </div>
                {gatherGroups.length > 0 ? (
                  <ul>
                    {gatherGroups.map((group) => {
                      const fresh = group.images;
                      const chosen = fresh.filter((image) => selected.has(image.url)).length;
                      const open = openGather === group.key;
                      return (
                        <li key={group.key} className="border-b border-line">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              aria-pressed={pdfChapters.has(group.key)}
                              aria-label={pdfChapters.has(group.key) ? "Remove chapter from PDF" : "Add chapter to PDF"}
                              className={`flex size-11 shrink-0 items-center justify-center rounded-md border ${pdfChapters.has(group.key) ? "border-brass bg-brass text-on-accent" : "border-line"}`}
                              onClick={() => {
                                setPdfChapters((current) => {
                                  const next = new Set(current);
                                  if (next.has(group.key)) next.delete(group.key);
                                  else next.add(group.key);
                                  return next;
                                });
                              }}
                            >
                              <span className={`size-3 rounded-sm border ${pdfChapters.has(group.key) ? "border-ink bg-ink" : "border-muted"}`} />
                            </button>
                            <button
                              type="button"
                              aria-pressed={chosen > 0 && chosen === fresh.length}
                              aria-label={chosen === fresh.length ? "Uncheck pages" : "Check pages"}
                              disabled={fresh.length === 0}
                              className={`flex size-11 shrink-0 items-center justify-center rounded-md border ${chosen > 0 ? "border-brass bg-brass text-on-accent" : "border-line"}`}
                              onClick={() => {
                                setSelected((current) => {
                                  const next = new Set(current);
                                  const clear = chosen === fresh.length;
                                  for (const image of fresh) {
                                    if (clear) next.delete(image.url);
                                    else next.add(image.url);
                                  }
                                  return next;
                                });
                              }}
                            >
                              <span className={`size-3 rounded-sm border ${chosen > 0 ? "border-ink bg-ink" : "border-muted"}`} />
                            </button>
                            <button
                              type="button"
                              disabled={chosen === 0}
                              className="h-11 shrink-0 px-2 text-sm text-danger disabled:text-muted"
                              onClick={() => {
                                const drop = fresh.filter((image) => selected.has(image.url)).map((image) => image.url);
                                if (drop.length === 0) return;
                                for (const url of drop) rejected.current.add(url);
                                const gone = new Set(drop);
                                setResult((current) => current ? { ...current, images: current.images.filter((image) => !gone.has(image.url)) } : current);
                                setSelected((current) => {
                                  const next = new Set(current);
                                  for (const url of gone) next.delete(url);
                                  return next;
                                });
                                const ids = cabinet.pieces.filter((piece) => gone.has(piece.imageUrl)).map((piece) => piece.id);
                                for (const id of ids) void removePiece(id);
                              }}
                            >
                              {chosen > 0 ? `Delete ${chosen}` : "Delete"}
                            </button>
                            <button
                              type="button"
                              className="flex min-w-0 flex-1 items-baseline justify-between gap-3 py-3 text-left"
                              aria-expanded={open}
                              onClick={() => setOpenGather((current) => (current === group.key ? null : group.key))}
                            >
                              <span>{group.number !== null ? `Chapter ${group.number}` : "This page"}</span>
                              <span className="text-sm text-muted tabular-nums">
                                {chosen > 0 ? `${chosen} of ${fresh.length} selected` : `${fresh.length} pictures`}
                              </span>
                            </button>
                          </div>
                          {open ? (
                            <div className="grid grid-cols-2 gap-3 pb-3 sm:grid-cols-3 lg:grid-cols-4">
                              {group.images.map((image) => {
                                const already = keptUrls.has(image.url);
                                const credit = credits.has(image.url);
                                const on = selected.has(image.url);
                                const page = pageIndex(image.alt);
                                return (
                                  <button
                                    key={image.url}
                                    type="button"
                                    aria-pressed={on}
                                    onClick={() => {
                                      setSelected((current) => {
                                        const next = new Set(current);
                                        if (next.has(image.url)) next.delete(image.url);
                                        else next.add(image.url);
                                        return next;
                                      });
                                    }}
                                    className={`overflow-hidden rounded-md border bg-bg text-left ${on ? "border-brass" : "border-line"}`}
                                  >
                                    <img
                                      src={appPath(`/api/image?url=${encodeURIComponent(image.url)}`)}
                                      alt={image.alt || "Gathered picture"}
                                      className="aspect-square w-full object-contain"
                                      loading={page === 1 || (page !== null && page > group.images.length - 4) ? "eager" : "lazy"}
                                      onLoad={(event) => {
                                        const node = event.currentTarget;
                                        const edge = page === 1 || (page !== null && page > group.images.length - 4);
                                        if (!edge) return;
                                        const canvas = document.createElement("canvas");
                                        canvas.width = 24;
                                        canvas.height = 24;
                                        const context = canvas.getContext("2d");
                                        let light = 0;
                                        let strip = 0;
                                        if (context) {
                                          context.drawImage(node, 0, 0, 24, 24);
                                          const data = context.getImageData(0, 0, 24, 24).data;
                                          let count = 0;
                                          const n = data.length / 4;
                                          for (let i = 0; i < data.length; i += 4) {
                                            if ((data[i] ?? 0) > 200 && (data[i + 1] ?? 0) > 200 && (data[i + 2] ?? 0) > 200) count += 1;
                                          }
                                          light = n === 0 ? 0 : count / n;
                                          context.clearRect(0, 0, 24, 24);
                                          context.drawImage(node, 0, node.naturalHeight * 0.8, node.naturalWidth, node.naturalHeight * 0.2, 0, 0, 24, 24);
                                          const band = context.getImageData(0, 0, 24, 24).data;
                                          let bandCount = 0;
                                          const bn = band.length / 4;
                                          for (let i = 0; i < band.length; i += 4) {
                                            if ((band[i] ?? 0) > 200 && (band[i + 1] ?? 0) > 200 && (band[i + 2] ?? 0) > 200) bandCount += 1;
                                          }
                                          strip = bn === 0 ? 0 : bandCount / bn;
                                        }
                                        let brand = 0;
                                        if (context) {
                                          const band = context.getImageData(0, 0, 24, 24).data;
                                          let orange = 0;
                                          const bn = band.length / 4;
                                          for (let i = 0; i < band.length; i += 4) {
                                            const r = band[i] ?? 0;
                                            const g = band[i + 1] ?? 0;
                                            const b = band[i + 2] ?? 0;
                                            if (r > 170 && g < 140 && b < 100) orange += 1;
                                          }
                                          brand = bn === 0 ? 0 : orange / bn;
                                        }
                                        if (!isCreditInsert(node.naturalWidth, node.naturalHeight, image.alt, light, strip, brand)) return;
                                        rejected.current.add(image.url);
                                        setResult((current) => current ? { ...current, images: current.images.filter((item) => item.url !== image.url) } : current);
                                      }}
                                    />
                                    <span className="block truncate px-2 py-2 text-xs text-muted">
                                      {on ? "Selected" : page !== null ? `Page ${page}` : "Page"}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            ) : null}

            <div className={showPageTools ? "flex flex-col gap-2" : "hidden"}>
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
                <label className="sr-only" htmlFor="search">Search the cabinet</label>
                <input
                  id="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search title, artist, tag, source"
                  className="h-11 w-full rounded-md border border-line bg-surface pr-11 pl-10 text-base placeholder:text-muted"
                />
                {query ? (
                  <button
                    type="button"
                    className="absolute top-1/2 right-2 flex size-8 -translate-y-1/2 items-center justify-center text-muted"
                    aria-label="Clear search"
                    onClick={() => setQuery("")}
                  >
                    <X className="size-4" />
                  </button>
                ) : null}
              </div>
              <label className="sr-only" htmlFor="sort">Sort</label>
              <select
                id="sort"
                value={sort}
                onChange={(event) => setSort(event.target.value as Sort)}
                className="h-11 rounded-md border border-line bg-surface px-3 text-base"
              >
                <option value="scanned">As scanned</option>
                <option value="newest">Newest</option>
                <option value="oldest">Oldest</option>
                <option value="title">Title</option>
              </select>
              <div className="flex flex-wrap gap-2">
                <Button tone={layout === "wall" ? "primary" : "quiet"} className="px-3" aria-pressed={layout === "wall"} aria-label="Wall" onClick={() => setLayout("wall")}>
                  <LayoutGrid className="size-4" />
                </Button>
                <Button tone={layout === "index" ? "primary" : "quiet"} className="px-3" aria-pressed={layout === "index"} aria-label="Index" onClick={() => setLayout("index")}>
                  <List className="size-4" />
                </Button>
                <Button tone={layout === "read" ? "primary" : "quiet"} className="px-3" aria-pressed={layout === "read"} aria-label="Read" onClick={() => setLayout("read")}>
                  <BookOpen className="size-4" />
                </Button>
                <label className="sr-only" htmlFor="card-size">Card size</label>
                <select
                  id="card-size"
                  value={size}
                  onChange={(event) => setSize(event.target.value as "s" | "m" | "l")}
                  className="h-11 rounded-md border border-line bg-surface px-3 text-base"
                >
                  <option value="s">Small</option>
                  <option value="m">Medium</option>
                  <option value="l">Large</option>
                </select>
                <Button tone={captions ? "primary" : "quiet"} onClick={() => setCaptions((on) => !on)}>
                  Titles
                </Button>
                <p className="text-sm text-muted tabular-nums">{visible.length} in view</p>
              </div>
              {chapters.length > 1 ? (
                <div className="flex gap-2 overflow-x-auto">
                  <Chip active={chapter === "all"} onClick={() => setChapter("all")}>
                    All chapters
                  </Chip>
                  {chapters.map((item) => (
                    <Chip key={item.url || "device"} active={chapter === item.url} onClick={() => setChapter(item.url)}>
                      {item.label} ({item.count})
                    </Chip>
                  ))}
                </div>
              ) : null}
            </div>

            {cabinet.ready && showPageTools ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap gap-2">
                  <Button
                    tone={picking ? "primary" : "quiet"}
                    onClick={() => {
                      setPicking((on) => !on);
                      setPicked(new Set());
                    }}
                  >
                    {picking ? "Done" : "Select"}
                  </Button>
                  <Button tone="quiet" disabled={picking ? picked.size === 0 : visible.length === 0} onClick={() => sendOut()}>
                    <FolderOutput className="size-4" />
                    {picking && picked.size > 0 ? `Save ${picked.size}` : "Save these"}
                  </Button>
                  <Button tone="danger" disabled={picked.size === 0} onClick={() => void removeMarked()}>
                    {picked.size > 0 ? `Delete ${picked.size}` : "Delete"}
                  </Button>
                  {undoCount > 0 ? (
                    <Button
                      tone="quiet"
                      onClick={() => {
                        const rows = undoStack.current.pop();
                        setUndoCount(undoStack.current.length);
                        if (!rows || rows.length === 0) return;
                        void restorePieces(rows)
                          .then(() => toast.success(`Restored ${rows.length}.`))
                          .catch((error: unknown) => toast.error(message(error, "Could not restore those pictures.")));
                      }}
                    >
                      Undo
                    </Button>
                  ) : null}
                  {picking ? (
                    <>
                      <Button tone="quiet" onClick={() => setPicked(new Set(visible.map((piece) => piece.id)))}>
                        All in view
                      </Button>
                      <Button tone="quiet" onClick={() => setPicked(new Set())}>
                        Clear
                      </Button>
                    </>
                  ) : null}
                </div>
                {picking ? (
                  <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                    <p className="text-sm text-muted tabular-nums">{picked.size} selected</p>
                    <label className="sr-only" htmlFor="bulk-shelf">Move to shelf</label>
                    <select
                      id="bulk-shelf"
                      value={bulkShelf}
                      onChange={(event) => setBulkShelf(event.target.value)}
                      className="h-11 rounded-md border border-line bg-surface px-3 text-base"
                    >
                      {shelves.map((shelf) => (
                        <option key={shelf.id} value={shelf.id}>{shelf.name}</option>
                      ))}
                    </select>
                    <Button
                      tone="quiet"
                      disabled={picked.size === 0}
                      onClick={() => {
                        void movePieces([...picked], bulkShelf)
                          .then(() => {
                            toast.success(`Moved ${picked.size} to ${shelfNameOf(bulkShelf)}.`);
                            setPicked(new Set());
                          })
                          .catch((error: unknown) => toast.error(message(error, "Could not move those pictures.")));
                      }}
                    >
                      Move
                    </Button>
                    <label className="sr-only" htmlFor="bulk-tag">Tag</label>
                    <input
                      id="bulk-tag"
                      value={bulkTag}
                      onChange={(event) => setBulkTag(event.target.value)}
                      placeholder="Add a tag"
                      className="h-11 min-w-0 flex-1 rounded-md border border-line bg-surface px-3 text-base placeholder:text-muted sm:max-w-48"
                    />
                    <Button
                      tone="quiet"
                      disabled={picked.size === 0 || !bulkTag.trim()}
                      onClick={() => {
                        const tag = bulkTag.trim();
                        void tagPieces([...picked], tag)
                          .then(() => {
                            toast.success(`Tagged ${picked.size}.`);
                            setBulkTag("");
                            setPicked(new Set());
                          })
                          .catch((error: unknown) => toast.error(message(error, "Could not tag those pictures.")));
                      }}
                    >
                      Tag
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {handoff ? (
              <section className="rounded-md border border-line bg-surface p-4">
                <SaveDesk label={handoff.label} files={handoff.files} framed={framed} />
              </section>
            ) : null}

            {!cabinet.ready ? (
              <p className="text-muted">Opening the cabinet…</p>
            ) : cabinet.error ? (
              <p className="rounded-md border border-line px-4 py-3 text-sm">{cabinet.error}</p>
            ) : reading ? (
              <ReadView
                pieces={visible}
                cursorId={cursorId}
                rtl={progress.rtl}
                fit={progress.fit}
                bookmarked={cursorId ? progress.bookmarks.includes(cursorId) : false}
                onCursor={(id) => {
                  setCursorId(id);
                  anchor.current = visible.findIndex((item) => item.id === id);
                }}
                onOpen={setOpenId}
                onBack={() => {
                  setLayout("wall");
                  setPagesOpen(library.length === 0);
                }}
                onEnd={() => {
                  const series = library.find((item) => view.kind === "shelf" && item.shelfId === view.id);
                  const current = series?.chapters.findIndex((item) => item.track === chapter || item.sourcePage === chapter || item.pieces.some((piece) => piece.id === cursorId)) ?? -1;
                  const following = current >= 0 ? series?.chapters[current + 1] : undefined;
                  const piece = following?.pieces[0];
                  if (!piece) return;
                  openAt(piece);
                }}
                onFit={(fit) => remember({ ...progress, fit })}
                onDirection={() => remember({ ...progress, rtl: !progress.rtl })}
                onBookmark={() => {
                  if (!cursorId) return;
                  const has = progress.bookmarks.includes(cursorId);
                  remember({
                    ...progress,
                    bookmarks: has ? progress.bookmarks.filter((id) => id !== cursorId) : [...progress.bookmarks, cursorId],
                  });
                }}
                onReadChapter={() => {
                  const ids = visible.map((piece) => piece.id);
                  const seenIds = new Set([...progress.seen, ...ids]);
                  remember({ ...progress, seen: [...seenIds] });
                  toast.success("Chapter marked read.");
                }}
              />
            ) : !showPageTools ? null : visible.length === 0 ? (
              <div className="flex flex-col gap-2 py-6">
                <h2 className="text-xl">
                  {query ? "Nothing matches." : view.kind === "tag" ? "Nothing on this tag." : "This shelf is empty."}
                </h2>
                <p className="max-w-md text-muted">
                  {query ? "Try another word, or clear the search." : "Gather a chapter, or drop image files here."}
                </p>
              </div>
            ) : layout === "wall" ? (
              <div ref={gridRef} className={`grid ${size === "s" ? "grid-cols-3 gap-3 md:grid-cols-5 xl:grid-cols-8" : size === "l" ? "grid-cols-1 gap-4 sm:grid-cols-2" : "grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-4"}`}>
                {visible.map((piece) => (
                  <PieceCard
                    key={piece.id}
                    piece={piece}
                    marked={picked.has(piece.id)}
                    current={piece.id === cursorId}
                    captions={captions}
                    onOpen={(shift) => {
                      if (shift || picking) {
                        markPiece(piece.id, shift);
                        return;
                      }
                      setCursorId(piece.id);
                      anchor.current = visible.findIndex((item) => item.id === piece.id);
                      setOpenId(piece.id);
                    }}
                    onMark={() => markPiece(piece.id, false)}
                  />
                ))}
              </div>
            ) : (
              <ul className="flex flex-col gap-2">
                {visible.map((piece) => {
                  const src = pieceObjectUrl(piece.id);
                  const current = piece.id === cursorId;
                  return (
                    <li key={piece.id}>
                      <button
                        type="button"
                        data-piece={piece.id}
                        onClick={(event) => {
                          if (event.shiftKey || picking) {
                            markPiece(piece.id, event.shiftKey);
                            return;
                          }
                          setCursorId(piece.id);
                          anchor.current = visible.findIndex((item) => item.id === piece.id);
                          setOpenId(piece.id);
                        }}
                        className={`flex w-full items-center gap-3 rounded-md border bg-surface p-2 text-left hover:border-brass ${picked.has(piece.id) || current ? "border-brass" : "border-line"} ${current ? "outline outline-2 outline-offset-2 outline-brass" : ""}`}
                      >
                        {src ? <img src={src} alt="" className="size-16 shrink-0 object-cover" /> : <span className="size-16 bg-raised" />}
                        <span className="min-w-0">
                          <span className="block truncate">{piece.title}</span>
                          <span className="block truncate text-sm text-muted">
                            {[piece.artist, shelfNameOf(piece.shelfId), piece.host].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {cabinet.pieces.length > 0 && !reading ? (
              <p className="pb-4 text-sm text-muted">
                Drag a picture onto a shelf to file it. Save library writes a folder on this computer. Pictures in this preview are lost if the preview is replaced before that.
              </p>
            ) : null}
          </div>
          {dragOver ? (
            <div className="pointer-events-none absolute inset-3 flex items-center justify-center rounded-lg border border-brass bg-bg/90">
              <p className="font-display text-2xl">Drop to file</p>
            </div>
          ) : null}
        </main>
      </div>
      <Inspector
        piece={openPiece}
        shelves={shelves}
        onClose={() => setOpenId(null)}
        onPrev={openPiece ? () => stepPiece(-1) : undefined}
        onNext={openPiece ? () => stepPiece(1) : undefined}
      />
      <KeysSheet open={keysOpen} onClose={() => setKeysOpen(false)} />
    </div>
  );
}

function Chip({
  active,
  onClick,
  onFile,
  children,
}: {
  active: boolean;
  onClick: () => void;
  onFile?: (id: string) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onDragOver={onFile ? (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      } : undefined}
      onDrop={onFile ? (event) => {
        event.preventDefault();
        const id = event.dataTransfer.getData("application/x-vitrine");
        if (id) onFile(id);
      } : undefined}
      className={`h-11 shrink-0 rounded-full border px-4 text-sm ${active ? "border-brass bg-brass text-on-accent" : "border-line text-fg"}`}
    >
      {children}
    </button>
  );
}

function ShelfNav({
  view,
  shelves,
  pieces,
  hosts,
  tags,
  onView,
  onFile,
}: {
  view: View;
  shelves: Shelf[];
  pieces: Piece[];
  hosts: [string, number][];
  tags: { label: string; count: number }[];
  onView: (view: View) => void;
  onFile: (id: string, shelfId: string) => void;
}) {
  const count = (id?: string) => (id ? pieces.filter((piece) => piece.shelfId === id).length : pieces.length);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <NavButton active={view.kind === "all"} label="All pieces" count={count()} onClick={() => onView({ kind: "all" })} />
      </div>
      <div className="flex flex-col gap-1">
        {shelves.map((shelf) => (
          <NavButton
            key={shelf.id}
            active={view.kind === "shelf" && view.id === shelf.id}
            label={shelf.name}
            count={count(shelf.id)}
            onClick={() => onView({ kind: "shelf", id: shelf.id })}
            onFile={(id) => onFile(id, shelf.id)}
          />
        ))}
      </div>
      {tags.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="px-3 pb-1 text-sm text-muted">Tags</p>
          {tags.map((tag) => (
            <NavButton
              key={tag.label}
              active={view.kind === "tag" && view.tag.toLowerCase() === tag.label.toLowerCase()}
              label={tag.label}
              count={tag.count}
              onClick={() => onView({ kind: "tag", tag: tag.label })}
            />
          ))}
        </div>
      ) : null}
      {hosts.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="px-3 pb-1 text-sm text-muted">Sources</p>
          {hosts.map(([host, total]) => (
            <NavButton
              key={host}
              active={view.kind === "host" && view.host === host}
              label={host}
              count={total}
              onClick={() => onView({ kind: "host", host })}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function NavButton({
  active,
  label,
  count,
  onClick,
  onFile,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
  onFile?: (id: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onDragOver={onFile ? (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      } : undefined}
      onDrop={onFile ? (event) => {
        event.preventDefault();
        const id = event.dataTransfer.getData("application/x-vitrine");
        if (id) onFile(id);
      } : undefined}
      aria-current={active ? "true" : undefined}
      className={`flex h-11 items-center justify-between gap-3 rounded-md px-3 text-left text-sm ${active ? "bg-raised font-medium text-fg" : "text-fg hover:bg-raised"}`}
    >
      <span className="truncate">{label}</span>
      <span className="text-muted tabular-nums">{count}</span>
    </button>
  );
}

function PieceCard({
  piece,
  onOpen,
  onMark,
  marked,
  current,
  captions,
}: {
  piece: Piece;
  onOpen: (shift: boolean) => void;
  onMark: () => void;
  marked?: boolean;
  current?: boolean;
  captions?: boolean;
}) {
  const src = pieceObjectUrl(piece.id);
  return (
    <div
      data-piece={piece.id}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData("application/x-vitrine", piece.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      className={`relative overflow-hidden rounded-lg border bg-surface ${marked || current ? "border-brass" : "border-line"} ${current ? "outline outline-2 outline-offset-2 outline-brass" : ""}`}
    >
      <button
        type="button"
        aria-pressed={marked}
        aria-label={marked ? "Unmark" : "Mark"}
        onClick={(event) => {
          event.stopPropagation();
          onMark();
        }}
        className={`absolute top-2 left-2 z-10 flex size-8 items-center justify-center rounded-md border ${marked ? "border-brass bg-brass text-on-accent" : "border-line bg-bg/80 text-fg"}`}
      >
        <span className={`size-3 rounded-sm border ${marked ? "border-ink bg-ink" : "border-muted"}`} />
      </button>
      <button type="button" onClick={(event) => onOpen(event.shiftKey)} className="block w-full text-left">
        {src ? <img src={src} alt="" className="w-full" /> : <span className="block h-40 bg-raised" />}
        {captions ? (
          <span className="block px-3 py-2">
            <span className="block truncate text-sm">{piece.title}</span>
            <span className="block truncate text-xs text-muted">{piece.artist || piece.host || "Untitled"}</span>
          </span>
        ) : null}
      </button>
    </div>
  );
}

function ReadView({
  pieces,
  cursorId,
  rtl,
  fit,
  bookmarked,
  onCursor,
  onOpen,
  onBack,
  onEnd,
  onFit,
  onDirection,
  onBookmark,
  onReadChapter,
}: {
  pieces: Piece[];
  cursorId: string | null;
  rtl: boolean;
  fit: "width" | "height" | "page";
  bookmarked: boolean;
  onCursor: (id: string) => void;
  onOpen: (id: string) => void;
  onBack: () => void;
  onEnd: () => void;
  onFit: (fit: "width" | "height" | "page") => void;
  onDirection: () => void;
  onBookmark: () => void;
  onReadChapter: () => void;
}) {
  const found = pieces.findIndex((piece) => piece.id === cursorId);
  const index = found < 0 ? 0 : found;
  const piece = pieces[index];
  if (!piece) return null;
  const src = pieceObjectUrl(piece.id);
  const go = (delta: number) => {
    const next = pieces[index + delta];
    if (next) onCursor(next.id);
    else if (delta > 0) onEnd();
  };
  const fitClass = fit === "width" ? "w-full" : fit === "height" ? "max-h-stage w-auto" : "mx-auto max-h-stage w-full object-contain";
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button tone="quiet" onClick={onBack}>Library</Button>
        <Button tone="quiet" disabled={index <= 0} onClick={() => go(-1)}>Previous</Button>
        <p className="text-sm text-muted tabular-nums">{index + 1} of {pieces.length}</p>
        <Button tone="quiet" onClick={() => go(1)}>{index >= pieces.length - 1 ? "Next chapter" : "Next"}</Button>
      </div>
      <div className="relative flex items-center justify-center bg-ink">
        {src ? <img src={src} alt={piece.title} className={fitClass} /> : <div className="h-80 bg-raised" />}
        <button type="button" aria-label="Previous page" className={`absolute inset-y-0 w-1/4 ${rtl ? "right-0" : "left-0"}`} onClick={() => go(-1)} />
        <button type="button" aria-label="Next page" className={`absolute inset-y-0 w-1/4 ${rtl ? "left-0" : "right-0"}`} onClick={() => go(1)} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 truncate text-sm">{piece.title}</p>
        <div className="flex flex-wrap gap-2">
          <Button tone="quiet" onClick={() => onFit(fit === "page" ? "width" : fit === "width" ? "height" : "page")}>
            {fit === "width" ? "Fit width" : fit === "height" ? "Fit height" : "Fit page"}
          </Button>
          <Button tone="quiet" onClick={onDirection}>{rtl ? "Right to left" : "Left to right"}</Button>
          <Button tone={bookmarked ? "primary" : "quiet"} onClick={onBookmark}>{bookmarked ? "Bookmarked" : "Bookmark"}</Button>
          <Button tone="quiet" onClick={onReadChapter}>Mark read</Button>
          <Button tone="quiet" onClick={() => onOpen(piece.id)}>Open</Button>
        </div>
      </div>
    </div>
  );
}
