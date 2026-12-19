import * as Dialog from "@radix-ui/react-dialog";
import { fileSave } from "browser-fs-access";
import {
  Ban,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileDown,
  FolderOutput,
  ImagePlus,
  LayoutGrid,
  Loader2,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/cabinet/button";
import { EdgeReviewView } from "@/components/cabinet/edge-review";
import { Inspector } from "@/components/cabinet/inspector";
import { KeysSheet } from "@/components/cabinet/keys-sheet";
import { PdfExportDialog, type PdfMode, type PdfQuality } from "@/components/cabinet/pdf-dialog";
import { SaveDesk } from "@/components/cabinet/save-desk";
import { appPath } from "@/lib/app-path";
import {
  UNSORTED_ID,
  addPiecesBatch,
  bootCabinet,
  clearAllPieces,
  ensureShelf,
  getCabinetSnapshot,
  pieceBlob,
  pieceObjectUrl,
  removePieces,
  restorePieces,
  useCabinet,
  type Piece,
  type PieceInput,
} from "@/lib/cabinet-store";
import { chapterPdf, type PdfOptions } from "@/lib/chapter-pdf";
import { CRAWL_DEPTH, descend, pushDescent, type Frame } from "@/lib/crawl";
import { buildSeriesManifest, type ManifestChapter, type ManifestPage } from "@/lib/export-manifest";
import { zipStored, type NamedFile } from "@/lib/export-set";
import { LONG_EDGE, fitPicture } from "@/lib/fit-picture";
import { fileTitle, formatBytes } from "@/lib/format";
import type { GatheredImage, GatherResult } from "@/lib/gather-types";
import { gatherPage } from "@/lib/gather.functions";
import {
  computeDHash,
  imageDimensions,
  matchesAnyDHash,
  probeEdgeBlob,
  sniffImageMime,
} from "@/lib/image-probe";
import {
  isControlTarget,
  isEditableTarget,
  matchKey,
  runsWhileTyping,
  type Command,
} from "@/lib/keys";
import {
  archivePath,
  buildLibrary,
  canonicalPage,
  chapterFolder,
  chapterId,
  chapterNumber,
  chapterQueue,
  comicInfo,
  isCreditInsert,
  pageFile,
  pageIndex,
  safeSegment,
  seriesTitle,
  storedChapterId,
  type Chapter,
  type Series,
} from "@/lib/library";
import { readProgress, writeProgress, type Progress } from "@/lib/progress";
import { SAVE_CHANNEL, isSaveReady } from "@/lib/save-channel";
import { detectSplitPairs, stitchPairBlob } from "@/lib/stitch-pages";
import { readImageFrames } from "@/lib/stream-frames";

const KEEP_LANES = 10;
const STREAM_CONCURRENCY = 14;
const CHAPTER_CONCURRENCY = 3;
const PREFETCH_AHEAD = 4;
const FLUSH_CHUNK_SIZE = 10;
const MAX_CHAPTERS_PER_RUN = 500;
const MAX_QUARANTINED = 120;
const DISMISSED_KEY = "vitrine-dismissed";
const BLOCKED_HASHES_KEY = "vitrine-blocked-hashes";
const URL_KEY = "vitrine-url";

const LOCAL_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

type FailedChapter = { url: string; label: string; reason: string };
type ActiveChapter = { key: string; label: string; number: number | null; received: number; total: number };
type QuarantinedPage = {
  id: string;
  rowKey: string;
  reason: string;
  previewUrl: string;
  input: PieceInput;
};

function readBlockedHashes(): string[] {
  try {
    const raw = localStorage.getItem(BLOCKED_HASHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.length === 16) : [];
  } catch {
    return [];
  }
}

function writeBlockedHashes(hashes: string[]) {
  try {
    localStorage.setItem(BLOCKED_HASHES_KEY, JSON.stringify([...new Set(hashes)].slice(-200)));
  } catch {
    // Ignore storage errors.
  }
}

function isNonTrivialDHash(hash: string): boolean {
  return hash.length === 16 && hash !== "0000000000000000" && hash !== "ffffffffffffffff";
}

function creditReason(width: number, height: number, light: number, strip: number, brand: number): string {
  const ratio = width / Math.max(height, 1);
  if (ratio >= 1.55 && height >= 600) return "wide banner";
  if (width >= 960 && width <= 1040 && height >= 1300 && height <= 1380 && ratio < 0.85) return "staff card";
  if (light >= 0.78 && height >= 600) return "white promo";
  if (light >= 0.68 && strip >= 0.88 && height >= 600) return "support strip";
  if (ratio >= 0.97 && ratio <= 1.03 && height >= 600) return "square card";
  if (ratio <= 0.58 && height >= 1200 && height <= 2200) return "vertical promo";
  if (brand >= 0.04 && height >= 400) return "brand banner";
  return "credit insert";
}

function parseOptionalChapter(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const num = Number.parseInt(trimmed, 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function readStorageUrl(): string {
  try {
    return localStorage.getItem(URL_KEY) ?? "";
  } catch {
    return "";
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function chapterLabelFromUrl(url: string): string {
  if (!url) return "This device";
  try {
    const path = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
    return path.replace(/[-_]+/g, " ").replace(/\.[a-z0-9]+$/i, "").slice(0, 48) || "Chapter";
  } catch {
    return "Chapter";
  }
}

function isChapterImage(image: GatheredImage): boolean {
  if (/\b(?:image|page)\s+\d{1,5}\b/i.test(image.alt)) return true;
  const text = `${image.url} ${image.alt}`.toLowerCase();
  return !/ko-fi|cup-border|\/cropped-|favicon|gravatar/.test(text);
}

async function pullImage(remote: string, referer?: string): Promise<{ bytes: Uint8Array; mime: string }> {
  let last = "Could not keep that picture.";
  const query = referer
    ? `/api/image?url=${encodeURIComponent(remote)}&ref=${encodeURIComponent(referer)}`
    : `/api/image?url=${encodeURIComponent(remote)}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(appPath(query));
      if (response.ok) {
        const headerMime = (response.headers.get("content-type") || "image/jpeg").split(";")[0]?.trim() || "image/jpeg";
        const bytes = new Uint8Array(await response.arrayBuffer());
        const mime = sniffImageMime(bytes) ?? headerMime;
        return { bytes, mime };
      }
      try {
        const body = (await response.json()) as { error?: string };
        if (body.error) last = body.error;
      } catch {
        // Non-JSON error body.
      }
      if (response.status >= 400 && response.status < 429 && response.status !== 408) break;
    } catch {
      last = "Network error while fetching picture.";
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  throw new Error(last);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) return "";
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function triggerBlobDownload(blob: Blob, fileName: string) {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

async function savePdfBlob(blob: Blob, fileName: string) {
  try {
    await fileSave(blob, { fileName, extensions: [".pdf"], mimeTypes: ["application/pdf"] });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    triggerBlobDownload(blob, fileName);
  }
}

function buildCrawlFallback(first: GatherResult): string[] {
  if (first.follow.length === 0) return [first.pageUrl];
  const seen = new Set<string>([canonicalPage(first.pageUrl)]);
  const stack: Frame[] = [];
  const nextFollow = first.follow.filter((link) => {
    const key = canonicalPage(link);
    return key !== canonicalPage(first.pageUrl);
  });
  pushDescent(stack, descend(0, nextFollow, seen, CRAWL_DEPTH), seen);
  const out = [first.pageUrl];
  for (const frame of stack.reverse()) {
    if (out.length >= MAX_CHAPTERS_PER_RUN) break;
    out.push(frame.url);
  }
  return out;
}

function resolveImportQueue(
  first: GatherResult,
  fromChapter: number | null = null,
  toChapter: number | null = null,
): string[] {
  const menu = chapterQueue(first.pageUrl, first.follow);
  if (menu.length > 0) {
    const startNumber = fromChapter ?? chapterNumber(first.pageUrl);
    const filtered = menu.filter((pageUrl) => {
      const number = chapterNumber(pageUrl);
      if (number === null) return startNumber === null && toChapter === null;
      if (startNumber !== null && number < startNumber) return false;
      if (toChapter !== null && number > toChapter) return false;
      return true;
    });
    return (filtered.length > 0 ? filtered : fromChapter !== null || toChapter !== null ? [] : [first.pageUrl]).slice(
      0,
      MAX_CHAPTERS_PER_RUN,
    );
  }
  return buildCrawlFallback(first);
}

function pieceMatchesQuery(piece: Piece, needle: string, shelfName: string): boolean {
  if (!needle) return true;
  return [shelfName, piece.title, piece.artist, piece.notes, piece.host, piece.tags.join(" "), piece.sourcePage]
    .join("\n")
    .toLowerCase()
    .includes(needle);
}

export function CabinetApp() {
  const cabinet = useCabinet();
  const [url, setUrl] = useState(readStorageUrl);
  const [fromChapter, setFromChapter] = useState("");
  const [toChapter, setToChapter] = useState("");
  const [query, setQuery] = useState("");
  const [progress, setProgress] = useState<Progress>(readProgress);
  const [keysOpen, setKeysOpen] = useState(false);

  // Import state
  const [importing, setImporting] = useState(false);
  const [checkingSeries, setCheckingSeries] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState("");
  const [importDetail, setImportDetail] = useState("");
  const [activeChapters, setActiveChapters] = useState<Record<string, ActiveChapter>>({});
  const [failedChapters, setFailedChapters] = useState<FailedChapter[]>([]);
  const [queueCount, setQueueCount] = useState(0);
  const stopImport = useRef(false);
  const importAbortRef = useRef<AbortController | null>(null);
  const activeUrl = useRef("");
  const queuedUrls = useRef<string[]>([]);
  const busy = useRef(false);

  // Library / chapter interaction state
  const [selectedChapters, setSelectedChapters] = useState<Set<string>>(new Set());
  const [expandedChapter, setExpandedChapter] = useState<string | null>(null);
  const [pickedPages, setPickedPages] = useState<Set<string>>(new Set());
  const [openPieceId, setOpenPieceId] = useState<string | null>(null);
  const [readingChapterKey, setReadingChapterKey] = useState<string | null>(null);
  const [edgeReviewShelfId, setEdgeReviewShelfId] = useState<string | null>(null);
  const [cursorPieceId, setCursorPieceId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [stitching, setStitching] = useState(false);

  // Quarantine & perceptual blocklist state
  const [quarantined, setQuarantined] = useState<Record<string, QuarantinedPage[]>>({});
  const [quarantineOpen, setQuarantineOpen] = useState<Set<string>>(new Set());
  const [blockedHashes, setBlockedHashes] = useState<string[]>(readBlockedHashes);
  const blockedHashesRef = useRef<string[]>(blockedHashes);
  blockedHashesRef.current = blockedHashes;

  // Export & undo state
  const [pdfDialogOpen, setPdfDialogOpen] = useState(false);
  const [makingPdf, setMakingPdf] = useState(false);
  const [handoff, setHandoff] = useState<{ label: string; files: NamedFile[] } | null>(null);
  const [framed, setFramed] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [undoCount, setUndoCount] = useState(0);

  const dismissedRef = useRef<Set<string>>(new Set());
  const undoStack = useRef<{ rows: { piece: Piece; blob: Blob }[]; removeIds?: string[] }[]>([]);
  const anchorPageIndex = useRef<number | null>(null);
  const dragDepth = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const saveListener = useRef<((event: MessageEvent) => void) | null>(null);
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const gatherRef = useRef<(target?: string) => Promise<void>>(async () => {});
  const actRef = useRef<(command: Command, target: EventTarget | null) => void>(() => {});

  useEffect(() => {
    void bootCabinet();
    setFramed(window.parent !== window);
    try {
      localStorage.removeItem(DISMISSED_KEY);
    } catch {
      // Ignore storage restrictions.
    }
    return () => {
      if (saveListener.current) window.removeEventListener("message", saveListener.current);
    };
  }, []);

  useEffect(() => {
    try {
      if (url.trim()) localStorage.setItem(URL_KEY, url.trim());
    } catch {
      // Ignore storage errors.
    }
  }, [url]);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const text = event.clipboardData?.getData("text/plain")?.trim() ?? "";
      if (!/^https?:\/\//i.test(text)) return;
      event.preventDefault();
      setUrl(text);
      void gatherRef.current(text);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = matchKey(event);
      if (!command) return;
      if (isEditableTarget(event.target) && !runsWhileTyping(command.id)) return;
      if (isControlTarget(event.target) && (command.id === "open" || command.id === "mark")) return;
      event.preventDefault();
      actRef.current(command, event.target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const seen = useMemo(() => new Set(progress.seen), [progress.seen]);
  const shelfNames = useMemo(
    () => new Map(cabinet.shelves.map((shelf) => [shelf.id, shelf.name])),
    [cabinet.shelves],
  );
  const pieceById = useMemo(
    () => new Map(cabinet.pieces.map((piece) => [piece.id, piece])),
    [cabinet.pieces],
  );

  const filteredPieces = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return cabinet.pieces;
    return cabinet.pieces.filter((piece) =>
      pieceMatchesQuery(piece, needle, shelfNames.get(piece.shelfId) ?? "Unsorted"),
    );
  }, [cabinet.pieces, query, shelfNames]);

  const seriesList = useMemo(
    () => buildLibrary(filteredPieces, cabinet.shelves, seen, UNSORTED_ID),
    [filteredPieces, cabinet.shelves, seen],
  );

  const unsortedPieces = useMemo(
    () =>
      filteredPieces
        .filter((piece) => piece.shelfId === UNSORTED_ID)
        .sort((a, b) => a.order - b.order || a.savedAt - b.savedAt),
    [filteredPieces],
  );

  const allChapters = useMemo(() => {
    const list: (Chapter & { seriesName: string })[] = [];
    for (const series of seriesList) {
      for (const chapter of series.chapters) list.push({ ...chapter, seriesName: series.name });
    }
    return list;
  }, [seriesList]);

  const readingChapter = useMemo(
    () => (readingChapterKey ? allChapters.find((item) => item.key === readingChapterKey) ?? null : null),
    [allChapters, readingChapterKey],
  );

  const readingPieces = useMemo(() => {
    if (!readingChapter) return [];
    return readingChapter.pieces
      .map((item) => pieceById.get(item.id))
      .filter((item): item is Piece => Boolean(item));
  }, [pieceById, readingChapter]);

  const expandedPieces = useMemo(() => {
    if (!expandedChapter) return [];
    const found = allChapters.find((item) => item.key === expandedChapter);
    if (!found) return [];
    return found.pieces
      .map((item) => pieceById.get(item.id))
      .filter((item): item is Piece => Boolean(item));
  }, [allChapters, expandedChapter, pieceById]);

  const openPiece = openPieceId ? pieceById.get(openPieceId) ?? null : null;
  const totalBytes = useMemo(
    () => cabinet.pieces.reduce((sum, piece) => sum + piece.bytes, 0),
    [cabinet.pieces],
  );

  useEffect(() => {
    if (!readingChapter || !cursorPieceId) return;
    const current = progressRef.current;
    if (current.seen.includes(cursorPieceId) && current.history[0] === cursorPieceId) return;
    const next: Progress = {
      ...current,
      seen: current.seen.includes(cursorPieceId) ? current.seen : [...current.seen, cursorPieceId],
      history: [cursorPieceId, ...current.history.filter((id) => id !== cursorPieceId)].slice(0, 60),
      page: { ...current.page, [readingChapter.key]: cursorPieceId },
    };
    writeProgress(next);
    setProgress(next);
    const index = readingPieces.findIndex((piece) => piece.id === cursorPieceId);
    const upcoming = readingPieces[index + 1];
    const src = upcoming ? pieceObjectUrl(upcoming.id) : null;
    if (src) {
      const preload = new Image();
      preload.src = src;
    }
  }, [cursorPieceId, readingChapter, readingPieces]);

  function remember(next: Progress) {
    writeProgress(next);
    setProgress(next);
  }

  function markDismissed(urls: string[]) {
    for (const item of urls) {
      if (item) dismissedRef.current.add(item);
    }
  }

  function unmarkDismissed(urls: string[]) {
    for (const item of urls) {
      if (item) dismissedRef.current.delete(item);
    }
  }

  function addQuarantined(rowKey: string, reason: string, input: PieceInput) {
    const previewUrl = URL.createObjectURL(input.blob);
    const entry: QuarantinedPage = {
      id: crypto.randomUUID(),
      rowKey,
      reason,
      previewUrl,
      input,
    };
    setQuarantined((current) => {
      const existing = current[rowKey] ?? [];
      const next: Record<string, QuarantinedPage[]> = { ...current, [rowKey]: [...existing, entry] };
      let total = Object.values(next).reduce((sum, list) => sum + list.length, 0);
      if (total > MAX_QUARANTINED) {
        for (const key of Object.keys(next)) {
          const list = next[key];
          while (total > MAX_QUARANTINED && list && list.length > 0) {
            const dropped = list.shift();
            if (dropped) URL.revokeObjectURL(dropped.previewUrl);
            total -= 1;
          }
          if (list && list.length === 0) delete next[key];
        }
      }
      return next;
    });
  }

  function clearAllQuarantined() {
    setQuarantined((current) => {
      for (const list of Object.values(current)) {
        for (const item of list) URL.revokeObjectURL(item.previewUrl);
      }
      return {};
    });
    setQuarantineOpen(new Set());
  }

  async function restoreQuarantined(item: QuarantinedPage) {
    const [saved] = await addPiecesBatch([item.input]);
    URL.revokeObjectURL(item.previewUrl);
    setQuarantined((current) => {
      const list = (current[item.rowKey] ?? []).filter((entry) => entry.id !== item.id);
      const next = { ...current };
      if (list.length > 0) next[item.rowKey] = list;
      else delete next[item.rowKey];
      return next;
    });
    if (saved) toast.success(`Restored ${saved.title}.`);
  }

  async function processChapterPage(
    page: GatherResult,
    shelfId: string,
    seriesName: string,
    existingImageUrls: Set<string>,
    edgeHashes: Map<string, { pieceId: string | null; chapterKey: string }>,
    edgeDHashes: Map<string, { pieceId: string | null; chapterKey: string }>,
    recurringCreditHashes: Set<string>,
    recurringCreditDHashes: Set<string>,
    signal: AbortSignal,
  ): Promise<{ saved: number; creditsDropped: number; failedImages: number }> {
    const chapNum = chapterNumber(page.pageUrl, page.title);
    const chapKey = chapterId(page.pageUrl, page.title) || page.pageUrl;
    const rowKey = `${shelfId}\n${chapKey}`;
    const label = chapNum !== null ? `Chapter ${chapNum}` : chapterLabelFromUrl(page.pageUrl);
    const candidates = page.images.filter(
      (image) =>
        isChapterImage(image) &&
        !dismissedRef.current.has(image.url) &&
        !existingImageUrls.has(image.url),
    );
    if (candidates.length === 0) return { saved: 0, creditsDropped: 0, failedImages: 0 };

    const total = candidates.length;
    let received = 0;
    let totalSaved = 0;
    let creditsDropped = 0;
    let failedImages = 0;
    let pendingBatch: PieceInput[] = [];
    let flushChain: Promise<void> = Promise.resolve();
    const newEdgeUrls = new Map<string, { sha: string; dhash: string }>();
    const duplicatePieceIds: string[] = [];
    const edgeTasks: Promise<void>[] = [];

    const setRowProgress = (done: number) => {
      setActiveChapters((current) => ({
        ...current,
        [rowKey]: { key: rowKey, label, number: chapNum, received: done, total },
      }));
    };

    const clearRowProgress = () => {
      setActiveChapters((current) => {
        if (!(rowKey in current)) return current;
        const next = { ...current };
        delete next[rowKey];
        return next;
      });
    };

    const flushBatch = (items: PieceInput[]) => {
      if (items.length === 0) return;
      flushChain = flushChain.then(async () => {
        const filtered = items.filter((item) => {
          const info = newEdgeUrls.get(item.imageUrl);
          if (!info) return true;
          if (info.sha && recurringCreditHashes.has(info.sha)) return false;
          if (info.dhash && matchesAnyDHash(info.dhash, recurringCreditDHashes)) return false;
          return true;
        });
        if (filtered.length === 0) return;
        const saved = await addPiecesBatch(filtered);
        const lateDupIds: string[] = [];
        for (const piece of saved) {
          if (piece.imageUrl) existingImageUrls.add(piece.imageUrl);
          const info = newEdgeUrls.get(piece.imageUrl);
          if (!info) continue;
          if (
            (info.sha && recurringCreditHashes.has(info.sha)) ||
            (info.dhash && matchesAnyDHash(info.dhash, recurringCreditDHashes))
          ) {
            lateDupIds.push(piece.id);
            continue;
          }
          if (info.sha) {
            const entry = edgeHashes.get(info.sha);
            if (entry && entry.chapterKey === chapKey) entry.pieceId = piece.id;
          }
          if (info.dhash) {
            const dEntry = edgeDHashes.get(info.dhash);
            if (dEntry && dEntry.chapterKey === chapKey) dEntry.pieceId = piece.id;
          }
        }
        if (lateDupIds.length > 0) {
          await removePieces(lateDupIds);
        }
        totalSaved += saved.length - lateDupIds.length;
      });
    };

    const handleFrame = async (index: number, image: GatheredImage, bytes: Uint8Array, mime: string) => {
      if (stopImport.current || signal.aborted) return;
      if (dismissedRef.current.has(image.url)) return;

      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      let blob = new Blob([copy], { type: mime });
      let finalMime = mime;
      const rawDims = imageDimensions(bytes);
      let width = rawDims?.width ?? 0;
      let height = rawDims?.height ?? 0;

      const buildPieceInput = (): PieceInput => {
        const pageNum = pageIndex(image.alt);
        const tags = [`series:${seriesName}`];
        if (chapNum !== null) tags.push(`chapter:${chapNum}`);
        if (pageNum !== null) tags.push(`page:${pageNum}`);
        return {
          shelfId,
          title: image.alt || `Page ${String(pageNum ?? index + 1).padStart(3, "0")}`,
          artist: page.credit,
          notes: "",
          tags,
          sourcePage: page.pageUrl,
          imageUrl: image.url,
          host: page.host,
          width,
          height,
          mime: finalMime,
          blob,
          order: (chapNum ?? 0) * 100_000 + (pageNum ?? index + 1),
        };
      };

      const isEdge = index === 0 || index >= total - 4;
      if (isEdge) {
        let light = 0;
        let strip = 0;
        let brand = 0;
        try {
          const probed = await probeEdgeBlob(blob);
          width = width || probed.width;
          height = height || probed.height;
          light = probed.light;
          strip = probed.strip;
          brand = probed.brand;
        } catch {
          // Keep if pixel probe fails on an unusual codec.
        }
        if (stopImport.current || signal.aborted) return;
        if (width > 0 && height > 0 && isCreditInsert(width, height, image.alt, light, strip, brand)) {
          creditsDropped += 1;
          addQuarantined(rowKey, creditReason(width, height, light, strip, brand), buildPieceInput());
          return;
        }
        const sha = await sha256Hex(bytes);
        if (stopImport.current || signal.aborted) return;
        if (sha) {
          if (recurringCreditHashes.has(sha)) {
            creditsDropped += 1;
            addQuarantined(rowKey, "recurring credit", buildPieceInput());
            return;
          }
          const prior = edgeHashes.get(sha);
          if (prior && prior.chapterKey !== chapKey) {
            recurringCreditHashes.add(sha);
            if (prior.pieceId) duplicatePieceIds.push(prior.pieceId);
            edgeHashes.delete(sha);
            creditsDropped += 1;
            addQuarantined(rowKey, "recurring credit", buildPieceInput());
            return;
          }
          if (!prior) edgeHashes.set(sha, { pieceId: null, chapterKey: chapKey });
        }

        let dhash = "";
        try {
          const candidateDHash = await computeDHash(blob);
          if (isNonTrivialDHash(candidateDHash)) dhash = candidateDHash;
        } catch {
          // Ignore dHash errors on unusual codecs.
        }
        if (stopImport.current || signal.aborted) return;
        if (dhash) {
          if (matchesAnyDHash(dhash, blockedHashesRef.current)) {
            creditsDropped += 1;
            addQuarantined(rowKey, "blocked hash", buildPieceInput());
            return;
          }
          if (matchesAnyDHash(dhash, recurringCreditDHashes)) {
            creditsDropped += 1;
            addQuarantined(rowKey, "similar credit", buildPieceInput());
            return;
          }
          const priorD = [...edgeDHashes.entries()].find(
            ([existingHash, info]) =>
              info.chapterKey !== chapKey && matchesAnyDHash(dhash, [existingHash]),
          );
          if (priorD) {
            const [matchedHash, priorInfo] = priorD;
            recurringCreditDHashes.add(matchedHash);
            recurringCreditDHashes.add(dhash);
            if (priorInfo.pieceId) duplicatePieceIds.push(priorInfo.pieceId);
            edgeDHashes.delete(matchedHash);
            creditsDropped += 1;
            addQuarantined(rowKey, "similar credit", buildPieceInput());
            return;
          }
          if (!edgeDHashes.has(dhash)) edgeDHashes.set(dhash, { pieceId: null, chapterKey: chapKey });
        }
        if (sha || dhash) newEdgeUrls.set(image.url, { sha, dhash });
      }

      if (Math.max(width, height) > LONG_EDGE) {
        try {
          const fitted = await fitPicture(blob, finalMime);
          blob = fitted.blob;
          finalMime = fitted.mime;
          width = fitted.width;
          height = fitted.height;
        } catch {
          // Keep original if canvas scaling fails.
        }
      }

      if (stopImport.current || signal.aborted) return;
      pendingBatch.push(buildPieceInput());

      if (pendingBatch.length >= FLUSH_CHUNK_SIZE) {
        const chunk = pendingBatch;
        pendingBatch = [];
        flushBatch(chunk);
      }
    };

    const enqueueFrame = (index: number, image: GatheredImage, bytes: Uint8Array, mime: string) => {
      const task = handleFrame(index, image, bytes, mime).catch(() => {
        failedImages += 1;
      });
      edgeTasks.push(task);
    };

    setRowProgress(0);
    try {
      let streamed = false;
      try {
        const response = await fetch(appPath("/api/chapter-stream"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            urls: candidates.map((item) => item.url),
            referer: page.pageUrl,
            concurrency: STREAM_CONCURRENCY,
          }),
          signal,
        });
        if (response.ok && response.body) {
          streamed = true;
          for await (const frame of readImageFrames(response.body)) {
            if (stopImport.current || signal.aborted) break;
            received += 1;
            setRowProgress(received);
            const image = candidates[frame.header.index];
            if (!image) continue;
            if (frame.header.error || frame.bytes.length === 0) {
              failedImages += 1;
              continue;
            }
            const mime = sniffImageMime(frame.bytes) ?? (frame.header.mime || "image/jpeg");
            enqueueFrame(frame.header.index, image, frame.bytes, mime);
          }
        }
      } catch {
        if (signal.aborted || stopImport.current) {
          return { saved: totalSaved, creditsDropped, failedImages };
        }
        if (streamed) {
          // Stream failed midway; continue with whatever arrived.
        }
      }

      if (!streamed && !stopImport.current && !signal.aborted) {
        let cursor = 0;
        const worker = async () => {
          while (cursor < candidates.length && !stopImport.current && !signal.aborted) {
            const index = cursor;
            cursor += 1;
            const image = candidates[index];
            if (!image) continue;
            try {
              const got = await pullImage(image.url, page.pageUrl);
              received += 1;
              setRowProgress(received);
              enqueueFrame(index, image, got.bytes, got.mime);
            } catch {
              received += 1;
              setRowProgress(received);
              failedImages += 1;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(KEEP_LANES, candidates.length) }, () => worker()));
      }

      await Promise.all(edgeTasks);
      if (stopImport.current || signal.aborted) {
        await flushChain;
        return { saved: totalSaved, creditsDropped, failedImages };
      }

      if (pendingBatch.length > 0) {
        const tail = pendingBatch;
        pendingBatch = [];
        flushBatch(tail);
      }
      await flushChain;

      if (duplicatePieceIds.length > 0) {
        await removePieces(duplicatePieceIds);
      }

      return { saved: totalSaved, creditsDropped, failedImages };
    } finally {
      clearRowProgress();
    }
  }

  async function runImport(target = url, explicitQueue?: string[]) {
    const next = target.trim();
    if (!next && (!explicitQueue || explicitQueue.length === 0)) {
      toast.message("Paste a public chapter or gallery address first.");
      document.getElementById("page-url")?.focus();
      return;
    }

    if (busy.current) {
      if (next && activeUrl.current !== next && !queuedUrls.current.includes(next)) {
        queuedUrls.current.push(next);
        setQueueCount(queuedUrls.current.length);
        toast.message(`Queued (${queuedUrls.current.length} waiting).`);
      }
      return;
    }

    busy.current = true;
    stopImport.current = false;
    const abortController = new AbortController();
    importAbortRef.current = abortController;
    activeUrl.current = next;
    if (next) setUrl(next);
    setImporting(true);
    setActiveChapters({});
    setFailedChapters([]);
    setImportStatus("Reading chapter list…");
    setImportDetail("");

    let totalSaved = 0;
    let totalDropped = 0;
    let skippedExisting = 0;
    let chaptersSaved = 0;
    let chaptersProcessed = 0;
    const failures: FailedChapter[] = [];

    try {
      await bootCabinet();
      let queue: string[];
      let firstPage: GatherResult | null = null;

      if (explicitQueue && explicitQueue.length > 0) {
        queue = explicitQueue;
      } else {
        firstPage = await gatherPage({ data: { url: next } });
        if (stopImport.current || abortController.signal.aborted) return;
        const fromNum = parseOptionalChapter(fromChapter);
        const toNum = parseOptionalChapter(toChapter);
        queue = resolveImportQueue(firstPage, fromNum, toNum);
        if (queue.length === 0) {
          setImportStatus("Nothing in range");
          setImportDetail("No chapters matched your From / To range.");
          toast.message("No chapters matched your From / To range.");
          return;
        }
      }

      const seedPage = firstPage ?? (await gatherPage({ data: { url: queue[0] ?? next } }));
      if (stopImport.current || abortController.signal.aborted) return;

      const shelf = await ensureShelf(seriesTitle(seedPage.title || seedPage.host || "Series"));
      const livePieces = getCabinetSnapshot().pieces;
      const existingChapterIds = new Set<string>();
      const existingImageUrls = new Set<string>();
      for (const piece of livePieces) {
        if (piece.shelfId !== shelf.id) continue;
        if (piece.imageUrl) existingImageUrls.add(piece.imageUrl);
        const key = storedChapterId(piece);
        if (key) existingChapterIds.add(key);
      }

      const prefetched = new Map<string, Promise<GatherResult>>();
      const seedKey = canonicalPage(seedPage.pageUrl);
      prefetched.set(seedKey, Promise.resolve(seedPage));

      const schedulePrefetch = (fromIndex: number) => {
        for (let offset = 1; offset <= PREFETCH_AHEAD; offset += 1) {
          const targetUrl = queue[fromIndex + offset];
          if (!targetUrl) continue;
          const key = canonicalPage(targetUrl);
          if (prefetched.has(key)) continue;
          const chapKey = chapterId(targetUrl);
          if (chapKey && existingChapterIds.has(chapKey)) continue;
          prefetched.set(
            key,
            gatherPage({ data: { url: targetUrl } }).catch((err) => {
              prefetched.delete(key);
              throw err;
            }),
          );
        }
      };

      const updateSummaryLine = () => {
        setImportStatus(`Importing (${chaptersProcessed}/${queue.length})`);
        setImportDetail(
          `${chaptersSaved} chapters · ${totalSaved} pages saved${totalDropped > 0 ? ` · ${totalDropped} credits dropped` : ""}${skippedExisting > 0 ? ` · ${skippedExisting} already saved` : ""}`,
        );
      };

      const edgeHashes = new Map<string, { pieceId: string | null; chapterKey: string }>();
      const edgeDHashes = new Map<string, { pieceId: string | null; chapterKey: string }>();
      const recurringCreditHashes = new Set<string>();
      const recurringCreditDHashes = new Set<string>();

      // Seed cross-chapter edge hashes from already-saved chapters on this shelf so Check new / Fill missing dedupe recurring credits.
      const savedByChapter = new Map<string, Piece[]>();
      for (const piece of livePieces) {
        if (piece.shelfId !== shelf.id) continue;
        const chKey = storedChapterId(piece) || piece.sourcePage || "";
        if (!chKey) continue;
        const bucket = savedByChapter.get(chKey);
        if (bucket) bucket.push(piece);
        else savedByChapter.set(chKey, [piece]);
      }
      for (const [chKey, chPieces] of savedByChapter) {
        const sorted = [...chPieces].sort((a, b) => (pageIndex(a.title) ?? a.order) - (pageIndex(b.title) ?? b.order));
        const edgeIndices = new Set<number>();
        if (sorted.length > 0) edgeIndices.add(0);
        if (sorted.length > 1) edgeIndices.add(1);
        if (sorted.length > 1) edgeIndices.add(sorted.length - 1);
        if (sorted.length > 2) edgeIndices.add(sorted.length - 2);
        for (const idx of edgeIndices) {
          const piece = sorted[idx];
          if (!piece) continue;
          const blob = pieceBlob(piece.id);
          if (!blob) continue;
          try {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const sha = await sha256Hex(bytes);
            if (sha && !edgeHashes.has(sha)) edgeHashes.set(sha, { pieceId: piece.id, chapterKey: chKey });
          } catch {
            // Skip unreadable blob.
          }
          try {
            const candidateDHash = await computeDHash(blob);
            if (isNonTrivialDHash(candidateDHash) && !edgeDHashes.has(candidateDHash)) {
              edgeDHashes.set(candidateDHash, { pieceId: piece.id, chapterKey: chKey });
            }
          } catch {
            // Skip unreadable image.
          }
        }
      }

      let queueCursor = 0;

      const chapterWorker = async () => {
        while (!stopImport.current && !abortController.signal.aborted) {
          const index = queueCursor;
          queueCursor += 1;
          if (index >= queue.length) return;
          const pageUrl = queue[index];
          if (!pageUrl) continue;

          const chapNum = chapterNumber(pageUrl);
          const label = chapNum !== null ? `Chapter ${chapNum}` : chapterLabelFromUrl(pageUrl);
          const chapKey = chapterId(pageUrl);

          if (index > 0 && chapKey && existingChapterIds.has(chapKey)) {
            skippedExisting += 1;
            chaptersProcessed += 1;
            updateSummaryLine();
            continue;
          }

          schedulePrefetch(index);
          updateSummaryLine();

          let page: GatherResult | null = null;
          let lastError: unknown = null;
          for (let attempt = 0; attempt < 3 && !page; attempt += 1) {
            if (stopImport.current || abortController.signal.aborted) break;
            try {
              const key = canonicalPage(pageUrl);
              const promise = attempt === 0 ? prefetched.get(key) : undefined;
              const fetchTask = promise ?? gatherPage({ data: { url: pageUrl } });
              page = await Promise.race([
                fetchTask,
                new Promise<GatherResult>((_, reject) =>
                  window.setTimeout(() => reject(new Error("Chapter request timed out.")), 25_000),
                ),
              ]);
              prefetched.delete(key);
            } catch (err) {
              prefetched.delete(canonicalPage(pageUrl));
              lastError = err;
              if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
            }
          }

          if (stopImport.current || abortController.signal.aborted) break;
          if (!page) {
            chaptersProcessed += 1;
            failures.push({ url: pageUrl, label, reason: errorMessage(lastError, "Could not read chapter.") });
            updateSummaryLine();
            continue;
          }

          const result = await processChapterPage(
            page,
            shelf.id,
            shelf.name,
            existingImageUrls,
            edgeHashes,
            edgeDHashes,
            recurringCreditHashes,
            recurringCreditDHashes,
            abortController.signal,
          );
          chaptersProcessed += 1;
          totalSaved += result.saved;
          totalDropped += result.creditsDropped;
          if (result.saved > 0) {
            chaptersSaved += 1;
            if (chapKey) existingChapterIds.add(chapKey);
          } else if (chapKey && existingChapterIds.has(chapKey)) {
            skippedExisting += 1;
          }
          if (result.failedImages > 0 && result.saved === 0 && !stopImport.current) {
            failures.push({ url: pageUrl, label, reason: `${result.failedImages} images failed to download.` });
          }
          updateSummaryLine();
        }
      };

      const workers = Math.min(CHAPTER_CONCURRENCY, queue.length);
      await Promise.all(Array.from({ length: workers }, () => chapterWorker()));

      setFailedChapters(failures);
      const summaryParts = [
        `Saved ${totalSaved} pages across ${chaptersSaved} chapter${chaptersSaved === 1 ? "" : "s"}`,
      ];
      if (skippedExisting > 0) summaryParts.push(`${skippedExisting} already saved`);
      if (totalDropped > 0) summaryParts.push(`${totalDropped} credits dropped`);
      if (failures.length > 0) summaryParts.push(`${failures.length} failed`);
      const summary = `${summaryParts.join(" · ")}.`;
      setImportStatus(stopImport.current ? "Import stopped" : "Import finished");
      setImportDetail(summary);
      toast.success(summary);
    } catch (error) {
      if (!stopImport.current) {
        const msg = errorMessage(error, "Could not import that address.");
        setImportStatus("Import failed");
        setImportDetail(msg);
        toast.error(msg);
      }
    } finally {
      importAbortRef.current = null;
      busy.current = false;
      activeUrl.current = "";
      setActiveChapters({});
      setImporting(false);
      const upcoming = queuedUrls.current.shift();
      setQueueCount(queuedUrls.current.length);
      if (upcoming && !stopImport.current) {
        void gatherRef.current(upcoming);
      }
    }
  }

  gatherRef.current = (target) => runImport(target);

  async function importFiles(files: File[]) {
    const accepted = files.filter((file) => LOCAL_TYPES.has(file.type) && file.size <= 12 * 1024 * 1024);
    const skipped = files.length - accepted.length;
    if (accepted.length === 0) {
      toast.error(
        skipped
          ? "Those files were skipped. Use JPEG, PNG, GIF, WebP, AVIF, or BMP under 12 MB."
          : "No pictures in that drop.",
      );
      return;
    }
    const inputs: PieceInput[] = [];
    for (const [index, file] of accepted.entries()) {
      try {
        const fitted = await fitPicture(file, file.type);
        inputs.push({
          shelfId: UNSORTED_ID,
          title: fileTitle(file.name) || `Page ${String(index + 1).padStart(3, "0")}`,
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
          order: index,
        });
      } catch {
        // Skip unreadable image.
      }
    }
    const saved = await addPiecesBatch(inputs);
    if (saved.length > 0) {
      toast.success(`Filed ${saved.length} picture${saved.length === 1 ? "" : "s"}.`);
    }
    if (skipped > 0) toast.error(`${skipped} file${skipped === 1 ? "" : "s"} skipped.`);
  }

  async function archiveFilesForPieces(list: Piece[], fallbackSeries: string): Promise<NamedFile[]> {
    const groups = new Map<string, Piece[]>();
    for (const piece of list) {
      const key = `${piece.shelfId}\n${piece.sourcePage || piece.id}`;
      const group = groups.get(key);
      if (group) group.push(piece);
      else groups.set(key, [piece]);
    }
    const files: NamedFile[] = [];
    const bySeries = new Map<string, ManifestChapter[]>();

    for (const [key, group] of groups) {
      const ordered = [...group].sort((a, b) => {
        const left = pageIndex(a.title);
        const right = pageIndex(b.title);
        if (left !== null && right !== null && left !== right) return left - right;
        return a.order - b.order || a.savedAt - b.savedAt;
      });
      const source = key.split("\n").slice(1).join("\n");
      const series = shelfNames.get(ordered[0]?.shelfId ?? "") || fallbackSeries;
      const number = chapterNumber(source, ordered[0]?.title ?? "");
      const folder = chapterFolder(number, chapterLabelFromUrl(source));
      const manifestPages: ManifestPage[] = [];

      for (let index = 0; index < ordered.length; index += 1) {
        const piece = ordered[index];
        if (!piece) continue;
        const blob = pieceBlob(piece.id);
        if (!blob) continue;
        const relPath = archivePath(series, folder, pageFile(index, piece.mime));
        files.push({ name: relPath, blob });
        let sha256 = "";
        try {
          sha256 = await sha256Hex(new Uint8Array(await blob.arrayBuffer()));
        } catch {
          sha256 = "";
        }
        manifestPages.push({
          index: index + 1,
          file: relPath,
          title: piece.title,
          width: piece.width,
          height: piece.height,
          mime: piece.mime,
          bytes: piece.bytes,
          sha256,
          sourceUrl: piece.imageUrl,
        });
      }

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

      const listForSeries = bySeries.get(series) ?? [];
      listForSeries.push({
        number,
        folder: safeSegment(folder),
        sourcePage: source,
        pageCount: manifestPages.length,
        pages: manifestPages,
      });
      bySeries.set(series, listForSeries);
    }

    for (const [series, chapters] of bySeries) {
      const manifest = buildSeriesManifest({ series, chapters });
      files.push({
        name: `${safeSegment(series)}/manifest.json`,
        blob: new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" }),
      });
    }

    return files;
  }

  async function openSave(list: Piece[], label: string) {
    const files = await archiveFilesForPieces(list, "Vitrine");
    if (files.length === 0) {
      toast.error("Those pictures are not in this browser anymore.");
      return;
    }
    const exported = new Set(progress.exported);
    for (const piece of list) exported.add(piece.id);
    remember({ ...progress, exported: [...exported] });
    setHandoff({ label, files });

    if (window.parent === window) return;
    const popup = window.open(appPath("/save"), "vitrine-save", "popup,width=440,height=720");
    if (!popup) {
      toast.error("Popup blocked. Pack a zip in the Save dialog instead.");
      return;
    }
    if (saveListener.current) window.removeEventListener("message", saveListener.current);
    const send = () => {
      popup.postMessage({ channel: SAVE_CHANNEL, type: "files", label, files }, window.location.origin);
    };
    send();
    const onMessage = (event: MessageEvent) => {
      if (event.source !== popup || event.origin !== window.location.origin) return;
      if (!isSaveReady(event.data)) return;
      send();
    };
    saveListener.current = onMessage;
    window.addEventListener("message", onMessage);
  }

  async function exportChaptersPdf(chosenKeys: Set<string>, mode: PdfMode, quality: PdfQuality) {
    const chosen = allChapters
      .filter((item) => chosenKeys.has(item.key))
      .sort((a, b) => {
        if (a.seriesName !== b.seriesName) return a.seriesName.localeCompare(b.seriesName);
        if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
        return 0;
      });
    if (chosen.length === 0 || makingPdf) return;
    setMakingPdf(true);
    const options: PdfOptions | undefined =
      quality === "balanced"
        ? { maxWidth: 1600, jpegQuality: 0.88 }
        : quality === "compact"
          ? { maxWidth: 1200, jpegQuality: 0.82 }
          : undefined;
    const seriesSlug = (chosen[0]?.seriesName || "vitrine")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "vitrine";
    const loadPages = async (chapters: typeof chosen) => {
      const pages: { bytes: Uint8Array; mime: string }[] = [];
      for (const item of chapters) {
        for (const piece of item.pieces) {
          const blob = pieceBlob(piece.id);
          if (!blob) continue;
          pages.push({
            bytes: new Uint8Array(await blob.arrayBuffer()),
            mime: blob.type || piece.mime || "image/jpeg",
          });
        }
      }
      return pages;
    };

    try {
      if (mode === "combined") {
        const pages = await loadPages(chosen);
        if (pages.length === 0) {
          toast.message("Selected chapters have no stored pages.");
          return;
        }
        const pdf = await chapterPdf(pages, undefined, options);
        const firstNum = chosen[0]?.number;
        const lastNum = chosen.at(-1)?.number;
        const fileName =
          firstNum !== null && firstNum !== undefined && lastNum !== null && lastNum !== undefined
            ? `${seriesSlug}-ch-${firstNum}-${lastNum}.pdf`
            : `${seriesSlug}-chapters.pdf`;
        await savePdfBlob(pdf, fileName);
        toast.success(`Exported ${pages.length} pages to ${fileName}.`);
      } else {
        const chunkSize = mode === "per-chapter" ? 1 : 10;
        const files: NamedFile[] = [];
        for (let i = 0; i < chosen.length; i += chunkSize) {
          const slice = chosen.slice(i, i + chunkSize);
          const pages = await loadPages(slice);
          if (pages.length === 0) continue;
          const pdf = await chapterPdf(pages, undefined, options);
          const first = slice[0]?.number;
          const last = slice.at(-1)?.number;
          const name =
            slice.length === 1 && first !== null && first !== undefined
              ? `${safeSegment(chapterFolder(first, slice[0]?.label ?? "Chapter"))}.pdf`
              : first !== null && first !== undefined && last !== null && last !== undefined
                ? `${seriesSlug}-ch-${first}-${last}.pdf`
                : `${seriesSlug}-part-${Math.floor(i / chunkSize) + 1}.pdf`;
          files.push({ name, blob: pdf });
        }
        if (files.length === 0) {
          toast.message("Selected chapters have no stored pages.");
          return;
        }
        const zipBlob = await zipStored(files);
        const zipName = `${seriesSlug}-pdfs.zip`;
        triggerBlobDownload(zipBlob, zipName);
        toast.success(`Exported ${files.length} PDF${files.length === 1 ? "" : "s"} in ${zipName}.`);
      }
      setPdfDialogOpen(false);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      toast.error(errorMessage(error, "Could not create that PDF."));
    } finally {
      setMakingPdf(false);
    }
  }

  async function checkSeriesUpdates(series: Series, mode: "new" | "missing") {
    if (busy.current || checkingSeries) return;
    const latest = [...series.chapters]
      .filter((ch) => ch.sourcePage)
      .sort((a, b) => (b.number ?? 0) - (a.number ?? 0))[0];
    if (!latest) {
      toast.message("No source URL saved for this series.");
      return;
    }
    setCheckingSeries(`${series.shelfId}:${mode}`);
    try {
      const page = await gatherPage({ data: { url: latest.sourcePage } });
      const menu = chapterQueue(page.pageUrl, page.follow);
      if (mode === "new") {
        const savedNumbers = new Set(
          series.chapters.flatMap((ch) => (ch.number !== null ? [ch.number] : [])),
        );
        const maxSaved = savedNumbers.size > 0 ? Math.max(...savedNumbers) : 0;
        const newer = menu.filter((entry) => {
          const num = chapterNumber(entry);
          return num !== null && num > maxSaved && !savedNumbers.has(num);
        });
        if (newer.length === 0) {
          toast.message("Up to date — no newer chapters found.");
          return;
        }
        void runImport(newer[0] ?? "", newer);
      } else {
        const gapSet = new Set(series.gaps);
        const missing = menu.filter((entry) => {
          const num = chapterNumber(entry);
          return num !== null && gapSet.has(num);
        });
        if (missing.length === 0) {
          toast.message("Site does not list those missing chapters.");
          return;
        }
        void runImport(missing[0] ?? "", missing);
      }
    } catch (err) {
      toast.error(errorMessage(err, "Could not check the site for updates."));
    } finally {
      setCheckingSeries(null);
    }
  }

  async function stitchChapterSplits(pieces: Piece[], pairs: [number, number][]) {
    if (pairs.length === 0 || stitching) return;
    setStitching(true);
    try {
      const undoRows: { piece: Piece; blob: Blob }[] = [];
      const removeIds: string[] = [];
      const inputs: PieceInput[] = [];
      for (const [topIdx, bottomIdx] of pairs) {
        const top = pieces[topIdx];
        const bottom = pieces[bottomIdx];
        if (!top || !bottom) continue;
        const topBlob = pieceBlob(top.id);
        const bottomBlob = pieceBlob(bottom.id);
        if (!topBlob || !bottomBlob) continue;
        const stitched = await stitchPairBlob(topBlob, bottomBlob);
        undoRows.push({ piece: top, blob: topBlob }, { piece: bottom, blob: bottomBlob });
        removeIds.push(top.id, bottom.id);
        inputs.push({
          shelfId: top.shelfId,
          title: top.title,
          artist: top.artist,
          notes: top.notes,
          tags: top.tags,
          sourcePage: top.sourcePage,
          imageUrl: top.imageUrl,
          host: top.host,
          width: stitched.width,
          height: stitched.height,
          mime: stitched.mime,
          blob: stitched.blob,
          order: top.order,
        });
      }
      if (inputs.length === 0) return;
      await removePieces(removeIds);
      const created = await addPiecesBatch(inputs);
      undoStack.current.push({ rows: undoRows, removeIds: created.map((piece) => piece.id) });
      setUndoCount(undoStack.current.length);
      setPickedPages(new Set());
      toast.success(`Stitched ${inputs.length} split pages. Undo restores originals.`);
    } catch (err) {
      toast.error(errorMessage(err, "Could not stitch split pages."));
    } finally {
      setStitching(false);
    }
  }

  async function blockAcrossSeries(ids: string[], shelfId: string) {
    if (ids.length === 0) return;
    const newHashes: string[] = [];
    for (const id of ids) {
      const blob = pieceBlob(id);
      if (!blob) continue;
      try {
        const dhash = await computeDHash(blob);
        if (isNonTrivialDHash(dhash)) newHashes.push(dhash);
      } catch {
        // Ignore unreadable image.
      }
    }
    if (newHashes.length === 0) {
      toast.message("Could not compute a visual hash for those pages.");
      return;
    }
    const mergedBlocked = [...new Set([...blockedHashesRef.current, ...newHashes])];
    setBlockedHashes(mergedBlocked);
    writeBlockedHashes(mergedBlocked);

    // Find all visually matching edge pages across every chapter in this series.
    const series = seriesList.find((s) => s.shelfId === shelfId);
    const matchIds = new Set<string>(ids);
    if (series) {
      for (const ch of series.chapters) {
        const chPieces = ch.pieces
          .map((row) => pieceById.get(row.id))
          .filter((row): row is Piece => Boolean(row));
        const edgeIdx = new Set<number>();
        if (chPieces.length > 0) edgeIdx.add(0);
        if (chPieces.length > 1) edgeIdx.add(chPieces.length - 1);
        if (chPieces.length > 2) edgeIdx.add(chPieces.length - 2);
        for (const idx of edgeIdx) {
          const piece = chPieces[idx];
          if (!piece || matchIds.has(piece.id)) continue;
          const blob = pieceBlob(piece.id);
          if (!blob) continue;
          try {
            const dhash = await computeDHash(blob);
            if (isNonTrivialDHash(dhash) && matchesAnyDHash(dhash, newHashes)) {
              matchIds.add(piece.id);
            }
          } catch {
            // Skip unreadable image.
          }
        }
      }
    }
    await deletePiecesByIds([...matchIds], `${matchIds.size} matching page${matchIds.size === 1 ? "" : "s"}`);
  }

  async function deletePiecesByIds(ids: string[], label: string, rememberDismissed = true) {
    if (ids.length === 0) return;
    const undoRows: { piece: Piece; blob: Blob }[] = [];
    const urls: string[] = [];
    for (const id of ids) {
      const piece = pieceById.get(id);
      const blob = pieceBlob(id);
      if (piece && blob) undoRows.push({ piece, blob });
      if (piece?.imageUrl) urls.push(piece.imageUrl);
    }
    if (rememberDismissed) markDismissed(urls);
    else unmarkDismissed(urls);
    await removePieces(ids);
    if (undoRows.length > 0) {
      undoStack.current.push({ rows: undoRows });
      setUndoCount(undoStack.current.length);
    }
    setPickedPages((current) => {
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
    if (openPieceId && ids.includes(openPieceId)) setOpenPieceId(null);
    if (cursorPieceId && ids.includes(cursorPieceId)) setCursorPieceId(null);
    toast.success(`Deleted ${label}. Undo restores it.`);
  }

  async function undoDelete() {
    const entry = undoStack.current.pop();
    setUndoCount(undoStack.current.length);
    if (!entry || entry.rows.length === 0) {
      toast.message("Nothing to undo.");
      return;
    }
    if (entry.removeIds && entry.removeIds.length > 0) {
      await removePieces(entry.removeIds);
    }
    unmarkDismissed(entry.rows.map((row) => row.piece.imageUrl));
    await restorePieces(entry.rows);
    toast.success(`Restored ${entry.rows.length} page${entry.rows.length === 1 ? "" : "s"}.`);
  }

  function toggleChapterSelection(key: string) {
    setSelectedChapters((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function togglePagePick(id: string, shift: boolean) {
    const index = expandedPieces.findIndex((piece) => piece.id === id);
    if (index < 0) return;
    setCursorPieceId(id);
    if (shift && anchorPageIndex.current !== null) {
      const start = Math.min(anchorPageIndex.current, index);
      const end = Math.max(anchorPageIndex.current, index);
      setPickedPages((current) => {
        const next = new Set(current);
        for (const piece of expandedPieces.slice(start, end + 1)) next.add(piece.id);
        return next;
      });
      return;
    }
    anchorPageIndex.current = index;
    setPickedPages((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function openChapterReader(chapter: Chapter) {
    const firstUnread = chapter.pieces.find((piece) => !seen.has(piece.id)) ?? chapter.pieces[0];
    if (!firstUnread) return;
    setReadingChapterKey(chapter.key);
    setCursorPieceId(firstUnread.id);
  }

  function stepReaderChapter(delta: number) {
    if (!readingChapter) return;
    const index = allChapters.findIndex((item) => item.key === readingChapter.key);
    const next = allChapters[index + delta];
    if (!next) {
      setReadingChapterKey(null);
      return;
    }
    openChapterReader(next);
  }

  function stepInspector(delta: number) {
    const list = readingChapter ? readingPieces : expandedPieces;
    const currentId = openPieceId || cursorPieceId;
    const index = list.findIndex((piece) => piece.id === currentId);
    const next = list[index + delta];
    if (!next) return;
    setCursorPieceId(next.id);
    setOpenPieceId(next.id);
  }

  actRef.current = (command, target) => {
    if (keysOpen && command.id !== "close" && command.id !== "help") return;
    if (command.id === "close") {
      if (isEditableTarget(target)) {
        if (target instanceof HTMLElement) target.blur();
        return;
      }
      if (keysOpen) return setKeysOpen(false);
      if (openPieceId) return setOpenPieceId(null);
      if (handoff) return setHandoff(null);
      if (readingChapterKey) return setReadingChapterKey(null);
      if (pickedPages.size > 0) return setPickedPages(new Set());
      if (query) return setQuery("");
      return;
    }
    if (command.id === "help") return setKeysOpen((open) => !open);
    if (command.id === "search" || command.id === "find") {
      document.getElementById("search")?.focus();
      return;
    }
    if (command.id === "address") {
      document.getElementById("page-url")?.focus();
      return;
    }
    if (command.id === "gather") {
      void runImport();
      return;
    }
    if (command.id === "undo") {
      void undoDelete();
      return;
    }
    if (command.id === "remove" && expandedChapter && pickedPages.size > 0) {
      const ids = [...pickedPages];
      void deletePiecesByIds(ids, `${ids.length} page${ids.length === 1 ? "" : "s"}`);
      return;
    }
    if (command.id === "nextChapter" && readingChapter) {
      stepReaderChapter(1);
      return;
    }
    if (command.id === "prevChapter" && readingChapter) {
      stepReaderChapter(-1);
      return;
    }
    if ((command.id === "next" || command.id === "down") && readingChapter) {
      const idx = readingPieces.findIndex((p) => p.id === cursorPieceId);
      const next = readingPieces[idx + 1];
      if (next) setCursorPieceId(next.id);
      else stepReaderChapter(1);
      return;
    }
    if ((command.id === "prev" || command.id === "up") && readingChapter) {
      const idx = readingPieces.findIndex((p) => p.id === cursorPieceId);
      const prev = readingPieces[idx - 1];
      if (prev) setCursorPieceId(prev.id);
    }
  };

  const continuePiece = useMemo(() => {
    for (const id of progress.history) {
      const piece = pieceById.get(id);
      if (piece) return piece;
    }
    for (const chapter of allChapters) {
      const unread = chapter.pieces.find((piece) => !seen.has(piece.id));
      if (unread) return pieceById.get(unread.id) ?? null;
    }
    return null;
  }, [allChapters, pieceById, progress.history, seen]);

  const selectedPiecesForExport = useMemo(() => {
    const keys =
      selectedChapters.size > 0
        ? selectedChapters
        : new Set(allChapters.map((item) => item.key));
    const out: Piece[] = [];
    for (const item of allChapters) {
      if (!keys.has(item.key)) continue;
      for (const row of item.pieces) {
        const full = pieceById.get(row.id);
        if (full) out.push(full);
      }
    }
    return out;
  }, [allChapters, pieceById, selectedChapters]);

  const inspectorList = readingChapter ? readingPieces : expandedPieces;
  const inspectorIdx = openPiece ? inspectorList.findIndex((piece) => piece.id === openPiece.id) : -1;

  function onSubmitImport(event: FormEvent) {
    event.preventDefault();
    void runImport(url);
  }

  return (
    <div
      className="flex min-h-dvh flex-col bg-bg text-fg"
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
        if (dropped.trim()) {
          setUrl(dropped.trim());
          void runImport(dropped.trim());
        }
      }}
    >
      <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-line bg-surface px-4 md:px-6">
        <div className="flex items-baseline gap-3">
          <h1 className="font-display text-xl font-semibold tracking-tight">Vitrine</h1>
          {cabinet.pieces.length > 0 ? (
            <p className="text-sm text-muted tabular-nums">
              {allChapters.length} chapter{allChapters.length === 1 ? "" : "s"} · {cabinet.pieces.length} pages
              {totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ""}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-3">
          {undoCount > 0 ? (
            <Button tone="quiet" onClick={() => void undoDelete()}>
              <RotateCcw className="size-4" />
              Undo
            </Button>
          ) : null}
          <button
            type="button"
            className="text-sm text-muted hover:text-fg"
            onClick={() => setKeysOpen(true)}
          >
            Keys
          </button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-5 md:px-6">
        {!readingChapter ? (
          <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
            <form onSubmit={onSubmitImport} className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <label className="sr-only" htmlFor="page-url">
                Chapter or gallery address
              </label>
              <input
                id="page-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="Paste chapter address (e.g. https://site.com/comic/series-chapter-10/)"
                inputMode="url"
                className="h-11 min-w-0 flex-1 rounded-md border border-line bg-raised px-3 text-base text-fg placeholder:text-muted"
              />
              <div className="flex items-center gap-1.5">
                <label className="sr-only" htmlFor="from-chapter">
                  From chapter
                </label>
                <input
                  id="from-chapter"
                  type="number"
                  min={1}
                  inputMode="numeric"
                  value={fromChapter}
                  onChange={(event) => setFromChapter(event.target.value)}
                  placeholder="From"
                  className="h-11 w-20 rounded-md border border-line bg-raised px-2 text-sm text-fg placeholder:text-muted"
                />
                <span className="text-muted">–</span>
                <label className="sr-only" htmlFor="to-chapter">
                  To chapter
                </label>
                <input
                  id="to-chapter"
                  type="number"
                  min={1}
                  inputMode="numeric"
                  value={toChapter}
                  onChange={(event) => setToChapter(event.target.value)}
                  placeholder="To"
                  className="h-11 w-20 rounded-md border border-line bg-raised px-2 text-sm text-fg placeholder:text-muted"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" className="min-w-28">
                  {importing ? <Loader2 className="size-4 motion-safe:animate-spin" /> : null}
                  {importing ? "Queue" : "Import"}
                </Button>
                {importing ? (
                  <Button
                    type="button"
                    tone="quiet"
                    onClick={() => {
                      stopImport.current = true;
                      importAbortRef.current?.abort();
                      queuedUrls.current = [];
                      setQueueCount(0);
                      setImportStatus("Stopping…");
                    }}
                  >
                    Stop
                  </Button>
                ) : null}
                <Button type="button" tone="quiet" onClick={() => fileRef.current?.click()}>
                  <ImagePlus className="size-4" />
                  Files
                </Button>
                {cabinet.pieces.length > 0 ? (
                  confirmClearAll ? (
                    <>
                      <Button
                        type="button"
                        tone="danger"
                        onClick={() => {
                          stopImport.current = true;
                          importAbortRef.current?.abort();
                          queuedUrls.current = [];
                          setQueueCount(0);
                          setConfirmClearAll(false);
                          dismissedRef.current.clear();
                          clearAllQuarantined();
                          undoStack.current = [];
                          setUndoCount(0);
                          setSelectedChapters(new Set());
                          setExpandedChapter(null);
                          setEdgeReviewShelfId(null);
                          setPickedPages(new Set());
                          setFailedChapters([]);
                          setImportStatus("");
                          setImportDetail("");
                          void clearAllPieces().then(() => toast.success("Cleared cabinet."));
                        }}
                      >
                        Confirm clear
                      </Button>
                      <Button type="button" tone="quiet" onClick={() => setConfirmClearAll(false)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button type="button" tone="quiet" onClick={() => setConfirmClearAll(true)}>
                      Clear all
                    </Button>
                  )
                ) : null}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/gif,image/webp,image/avif,image/bmp"
                multiple
                className="sr-only"
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (files.length > 0) void importFiles(files);
                }}
              />
            </form>

            <div className="flex flex-col gap-1 text-sm text-muted">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p>
                  {importStatus
                    ? `${importStatus}${importDetail ? ` — ${importDetail}` : ""}`
                    : "Imports from this chapter through the end of the series, skipping credits and saved chapters."}
                  {queueCount > 0 ? ` (${queueCount} queued)` : ""}
                </p>
                {failedChapters.length > 0 && !importing ? (
                  <Button
                    tone="quiet"
                    onClick={() =>
                      void runImport(
                        failedChapters[0]?.url ?? "",
                        failedChapters.map((item) => item.url),
                      )
                    }
                  >
                    Retry {failedChapters.length} failed
                  </Button>
                ) : null}
              </div>
              {Object.keys(activeChapters).length > 0 ? (
                <p className="text-xs text-brass tabular-nums">
                  Downloading:{" "}
                  {Object.values(activeChapters)
                    .sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
                    .map((entry) => `${entry.label} (${entry.received}/${entry.total})`)
                    .join(" · ")}
                </p>
              ) : null}
            </div>
          </section>
        ) : null}

        {readingChapter && readingPieces.length > 0 ? (
          <ReadView
            chapterLabel={readingChapter.number !== null ? `Chapter ${readingChapter.number}` : readingChapter.label}
            pieces={readingPieces}
            cursorId={cursorPieceId}
            rtl={progress.rtl}
            fit={progress.fit}
            bookmarked={cursorPieceId ? progress.bookmarks.includes(cursorPieceId) : false}
            onCursor={setCursorPieceId}
            onOpen={setOpenPieceId}
            onBack={() => setReadingChapterKey(null)}
            onPrevChapter={() => stepReaderChapter(-1)}
            onNextChapter={() => stepReaderChapter(1)}
            onFit={(fit) => remember({ ...progress, fit })}
            onDirection={() => remember({ ...progress, rtl: !progress.rtl })}
            onBookmark={() => {
              if (!cursorPieceId) return;
              const next = progress.bookmarks.includes(cursorPieceId)
                ? progress.bookmarks.filter((id) => id !== cursorPieceId)
                : [...progress.bookmarks, cursorPieceId];
              remember({ ...progress, bookmarks: next });
            }}
          />
        ) : cabinet.pieces.length === 0 && !importing ? (
          <section className="rounded-lg border border-dashed border-line bg-surface/60 px-6 py-12 text-center">
            <p className="text-base font-medium">Your cabinet is empty</p>
            <p className="mt-1 text-sm text-muted">
              Paste a manga chapter URL above and click Import, or drop image files anywhere on this page.
            </p>
          </section>
        ) : (
          <section className="flex flex-col gap-5">
            {allChapters.length > 0 ? (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  {continuePiece ? (
                    <Button
                      onClick={() => {
                        const target = allChapters.find((item) =>
                          item.pieces.some((piece) => piece.id === continuePiece.id),
                        );
                        if (!target) return;
                        setReadingChapterKey(target.key);
                        setCursorPieceId(continuePiece.id);
                      }}
                    >
                      <BookOpen className="size-4" />
                      Continue
                    </Button>
                  ) : null}
                  <Button
                    tone="quiet"
                    onClick={() => {
                      if (selectedChapters.size === allChapters.length) {
                        setSelectedChapters(new Set());
                      } else {
                        setSelectedChapters(new Set(allChapters.map((item) => item.key)));
                      }
                    }}
                  >
                    {selectedChapters.size === allChapters.length ? "Clear selection" : "Select all"}
                  </Button>
                  <Button
                    tone="quiet"
                    disabled={makingPdf || selectedChapters.size === 0}
                    onClick={() => setPdfDialogOpen(true)}
                  >
                    <FileDown className="size-4" />
                    {makingPdf
                      ? "Making PDF…"
                      : selectedChapters.size > 0
                        ? `PDF (${selectedChapters.size})`
                        : "PDF"}
                  </Button>
                  <Button
                    tone="quiet"
                    disabled={selectedPiecesForExport.length === 0}
                    onClick={() =>
                      void openSave(
                        selectedPiecesForExport,
                        selectedChapters.size > 0
                          ? `${selectedChapters.size} chapters`
                          : seriesList[0]?.name || "Vitrine",
                      )
                    }
                  >
                    <FolderOutput className="size-4" />
                    {selectedChapters.size > 0 ? `Save (${selectedChapters.size})` : "Save all"}
                  </Button>
                </div>
                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
                  <label className="sr-only" htmlFor="search">
                    Filter chapters
                  </label>
                  <input
                    id="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Filter series or chapter"
                    className="h-11 w-full rounded-md border border-line bg-surface pr-9 pl-9 text-sm text-fg placeholder:text-muted"
                  />
                  {query ? (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => setQuery("")}
                      className="absolute top-1/2 right-2 flex size-7 -translate-y-1/2 items-center justify-center text-muted hover:text-fg"
                    >
                      <X className="size-4" />
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {edgeReviewShelfId && seriesList.some((s) => s.shelfId === edgeReviewShelfId) ? (
              <EdgeReviewView
                series={seriesList.find((s) => s.shelfId === edgeReviewShelfId)!}
                pieceById={pieceById}
                blockedCount={blockedHashes.length}
                onBack={() => setEdgeReviewShelfId(null)}
                onDelete={(ids, label) => void deletePiecesByIds(ids, label)}
                onBlockAcrossSeries={(ids, shelfId) => void blockAcrossSeries(ids, shelfId)}
                onClearBlocked={() => {
                  setBlockedHashes([]);
                  writeBlockedHashes([]);
                  toast.success("Cleared blocked credit hashes.");
                }}
                onInspect={(id) => setOpenPieceId(id)}
              />
            ) : (
              seriesList.map((series) => {
                const allSeriesSelected = series.chapters.every((item) => selectedChapters.has(item.key));
                const totalSeriesPages = series.chapters.reduce((sum, item) => sum + item.pieces.length, 0);
                return (
                  <div key={series.shelfId} className="rounded-lg border border-line bg-surface">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
                      <div>
                        <h2 className="font-display text-xl font-semibold">{series.name}</h2>
                        <p className="text-sm text-muted tabular-nums">
                          {series.chapters.length} chapter{series.chapters.length === 1 ? "" : "s"} · {totalSeriesPages}{" "}
                          pages
                          {series.unread > 0 ? ` · ${series.unread} unread` : " · Read"}
                          {series.gaps.length > 0 ? ` · missing ${series.gaps.join(", ")}` : ""}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          tone="quiet"
                          disabled={importing || checkingSeries !== null}
                          onClick={() => void checkSeriesUpdates(series, "new")}
                        >
                          <RefreshCw className={`size-4 ${checkingSeries === `${series.shelfId}:new` ? "motion-safe:animate-spin" : ""}`} />
                          Check new
                        </Button>
                        {series.gaps.length > 0 ? (
                          <Button
                            tone="quiet"
                            disabled={importing || checkingSeries !== null}
                            onClick={() => void checkSeriesUpdates(series, "missing")}
                          >
                            Fill {series.gaps.length} missing
                          </Button>
                        ) : null}
                        <Button
                          tone="quiet"
                          onClick={() => setEdgeReviewShelfId(series.shelfId)}
                        >
                          <LayoutGrid className="size-4" />
                          Edge review
                        </Button>
                        <Button
                          tone="quiet"
                          onClick={() => {
                            setSelectedChapters((current) => {
                              const next = new Set(current);
                              for (const item of series.chapters) {
                                if (allSeriesSelected) next.delete(item.key);
                                else next.add(item.key);
                              }
                              return next;
                            });
                          }}
                        >
                          {allSeriesSelected ? "Unselect series" : "Select series"}
                        </Button>
                      </div>
                    </div>

                  <ul className="divide-y divide-line">
                    {series.chapters.map((item) => {
                      const checked = selectedChapters.has(item.key);
                      const isExpanded = expandedChapter === item.key;
                      const label = item.number !== null ? `Chapter ${item.number}` : item.label;
                      const activeEntry = activeChapters[item.key];
                      const chosenInChapter = isExpanded
                        ? expandedPieces.filter((piece) => pickedPages.has(piece.id))
                        : [];

                      return (
                        <li key={item.key} className="px-4">
                          <div className="flex items-center gap-2 py-2">
                            <button
                              type="button"
                              aria-pressed={checked}
                              aria-label={`Select ${label}`}
                              onClick={() => toggleChapterSelection(item.key)}
                              className={`flex size-10 shrink-0 items-center justify-center rounded-md border ${
                                checked ? "border-brass bg-brass text-on-accent" : "border-line bg-raised"
                              }`}
                            >
                              <span
                                className={`size-3 rounded-sm border ${
                                  checked ? "border-on-accent bg-on-accent" : "border-muted"
                                }`}
                              />
                            </button>

                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              onClick={() => {
                                setPickedPages(new Set());
                                anchorPageIndex.current = null;
                                setExpandedChapter((current) => (current === item.key ? null : item.key));
                              }}
                              className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-md px-2 py-2 text-left hover:bg-raised"
                            >
                              <span className="flex min-w-0 items-center gap-2 font-medium">
                                {isExpanded ? (
                                  <ChevronDown className="size-4 shrink-0 text-muted" />
                                ) : (
                                  <ChevronRight className="size-4 shrink-0 text-muted" />
                                )}
                                <span className="truncate">{label}</span>
                              </span>
                              <span className="shrink-0 text-sm text-muted tabular-nums">
                                {activeEntry ? (
                                  <span className="mr-2 text-brass">
                                    downloading {activeEntry.received}/{activeEntry.total} ·
                                  </span>
                                ) : null}
                                {item.pieces.length} pages{item.unread > 0 ? ` · ${item.unread} left` : ""}
                              </span>
                            </button>

                            <Button tone="quiet" className="px-3" onClick={() => openChapterReader(item)}>
                              Read
                            </Button>
                            <Button
                              tone="quiet"
                              className="px-3"
                              onClick={() => {
                                const pieces = item.pieces
                                  .map((row) => pieceById.get(row.id))
                                  .filter((row): row is Piece => Boolean(row));
                                void openSave(pieces, `${series.name} ${label}`);
                              }}
                            >
                              Save
                            </Button>
                            <Button
                              tone="quiet"
                              aria-label={`Delete ${label}`}
                              className="px-3 text-danger hover:border-danger"
                              onClick={() => {
                                void deletePiecesByIds(
                                  item.pieces.map((row) => row.id),
                                  label,
                                  false,
                                );
                              }}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>

                          {isExpanded ? (
                            <div className="flex flex-col gap-3 border-t border-line/70 py-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <Button
                                    tone="danger"
                                    disabled={chosenInChapter.length === 0}
                                    onClick={() =>
                                      void deletePiecesByIds(
                                        chosenInChapter.map((piece) => piece.id),
                                        `${chosenInChapter.length} page${chosenInChapter.length === 1 ? "" : "s"}`,
                                      )
                                    }
                                  >
                                    {chosenInChapter.length > 0 ? `Delete ${chosenInChapter.length}` : "Delete"}
                                  </Button>
                                  <Button
                                    tone="quiet"
                                    onClick={() =>
                                      setPickedPages(new Set(expandedPieces.map((piece) => piece.id)))
                                    }
                                  >
                                    Select all pages
                                  </Button>
                                  <Button
                                    tone="quiet"
                                    disabled={chosenInChapter.length === 0}
                                    onClick={() =>
                                      void blockAcrossSeries(
                                        chosenInChapter.map((piece) => piece.id),
                                        series.shelfId,
                                      )
                                    }
                                  >
                                    <Ban className="size-4" />
                                    Block across series
                                  </Button>
                                  {(() => {
                                    const splitPairs = detectSplitPairs(expandedPieces);
                                    if (splitPairs.length < 3) return null;
                                    return (
                                      <Button
                                        tone="quiet"
                                        disabled={stitching}
                                        onClick={() => void stitchChapterSplits(expandedPieces, splitPairs)}
                                      >
                                        <Scissors className="size-4" />
                                        {stitching ? "Stitching…" : `Stitch ${splitPairs.length} split pages`}
                                      </Button>
                                    );
                                  })()}
                                  <Button
                                    tone="quiet"
                                    disabled={chosenInChapter.length === 0}
                                    onClick={() => setPickedPages(new Set())}
                                  >
                                    Clear
                                  </Button>
                                </div>
                                <p className="text-xs text-muted">
                                  Click pages to select · Shift-click for range · Double-click to inspect
                                </p>
                              </div>

                              {(quarantined[item.key]?.length ?? 0) > 0 ? (
                                <div className="rounded-md border border-line bg-bg/60 p-3">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setQuarantineOpen((current) => {
                                        const next = new Set(current);
                                        if (next.has(item.key)) next.delete(item.key);
                                        else next.add(item.key);
                                        return next;
                                      })
                                    }
                                    className="flex w-full items-center justify-between text-left text-xs font-medium text-muted hover:text-fg"
                                  >
                                    <span>
                                      {quarantined[item.key]?.length} auto-hidden credit
                                      {(quarantined[item.key]?.length ?? 0) === 1 ? "" : "s"}
                                    </span>
                                    <span>{quarantineOpen.has(item.key) ? "Hide" : "Review / restore"}</span>
                                  </button>
                                  {quarantineOpen.has(item.key) ? (
                                    <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                                      {(quarantined[item.key] ?? []).map((entry) => (
                                        <div
                                          key={entry.id}
                                          className="flex flex-col overflow-hidden rounded-md border border-line bg-raised"
                                        >
                                          <img
                                            src={entry.previewUrl}
                                            alt={entry.input.title}
                                            className="aspect-[3/4] w-full bg-bg object-contain"
                                          />
                                          <div className="flex flex-col gap-1 p-2">
                                            <span className="truncate text-xs text-muted">{entry.reason}</span>
                                            <Button
                                              tone="quiet"
                                              className="h-8 px-2 text-xs"
                                              onClick={() => void restoreQuarantined(entry)}
                                            >
                                              Restore
                                            </Button>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}

                              <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                                {expandedPieces.map((piece, index) => {
                                  const selected = pickedPages.has(piece.id);
                                  const src = pieceObjectUrl(piece.id);
                                  const pageNum = pageIndex(piece.title) ?? index + 1;
                                  return (
                                    <button
                                      key={piece.id}
                                      type="button"
                                      data-piece={piece.id}
                                      aria-pressed={selected}
                                      onClick={(event) => togglePagePick(piece.id, event.shiftKey)}
                                      onDoubleClick={() => setOpenPieceId(piece.id)}
                                      className={`overflow-hidden rounded-md border bg-raised text-left transition-colors ${
                                        selected
                                          ? "border-brass ring-2 ring-brass"
                                          : "border-line hover:border-brass/60"
                                      }`}
                                    >
                                      {src ? (
                                        <img
                                          src={src}
                                          alt={piece.title}
                                          loading="lazy"
                                          className="aspect-[3/4] w-full bg-bg object-contain"
                                        />
                                      ) : (
                                        <span className="block aspect-[3/4] bg-bg" />
                                      )}
                                      <span className="flex items-center justify-between gap-1 px-2 py-1.5 text-xs text-muted tabular-nums">
                                        <span>{selected ? `Selected · p.${pageNum}` : `Page ${pageNum}`}</span>
                                        {piece.width > 0 ? (
                                          <span>
                                            {piece.width}×{piece.height}
                                          </span>
                                        ) : null}
                                      </span>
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
                );
              })
            )}

            {unsortedPieces.length > 0 ? (
              <div className="rounded-lg border border-line bg-surface p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="font-display text-lg font-semibold">Dropped files ({unsortedPieces.length})</h2>
                  <Button
                    tone="quiet"
                    onClick={() => openSave(unsortedPieces, "Dropped files")}
                  >
                    <FolderOutput className="size-4" />
                    Save files
                  </Button>
                </div>
                <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                  {unsortedPieces.map((piece) => {
                    const src = pieceObjectUrl(piece.id);
                    return (
                      <button
                        key={piece.id}
                        type="button"
                        onClick={() => setOpenPieceId(piece.id)}
                        className="overflow-hidden rounded-md border border-line bg-raised text-left hover:border-brass"
                      >
                        {src ? (
                          <img src={src} alt={piece.title} className="aspect-[3/4] w-full object-contain" />
                        ) : null}
                        <span className="block truncate px-2 py-1.5 text-xs text-muted">{piece.title}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </section>
        )}
      </main>

      {dragOver ? (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center border-4 border-dashed border-brass bg-bg/85">
          <p className="rounded-md bg-surface px-6 py-4 text-lg font-medium shadow">
            Drop images or a chapter link to add to Vitrine
          </p>
        </div>
      ) : null}

      <Dialog.Root open={handoff !== null} onOpenChange={(open) => { if (!open) setHandoff(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/80" />
          <Dialog.Content className="fixed inset-x-4 top-1/2 z-50 mx-auto max-w-md -translate-y-1/2 rounded-lg border border-line bg-surface p-6 text-fg shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <Dialog.Title className="font-display text-lg font-semibold">Save to folder or ZIP</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" aria-label="Close save dialog" className="text-muted hover:text-fg">
                  <X className="size-4" />
                </button>
              </Dialog.Close>
            </div>
            {handoff ? <SaveDesk label={handoff.label} files={handoff.files} framed={framed} /> : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <PdfExportDialog
        open={pdfDialogOpen}
        chapterCount={selectedChapters.size}
        pageCount={allChapters
          .filter((item) => selectedChapters.has(item.key))
          .reduce((sum, item) => sum + item.pieces.length, 0)}
        busy={makingPdf}
        onClose={() => setPdfDialogOpen(false)}
        onExport={(mode, quality) => void exportChaptersPdf(selectedChapters, mode, quality)}
      />

      <Inspector
        piece={openPiece}
        shelves={cabinet.shelves}
        onClose={() => setOpenPieceId(null)}
        onPrev={inspectorIdx > 0 ? () => stepInspector(-1) : undefined}
        onNext={inspectorIdx >= 0 && inspectorIdx < inspectorList.length - 1 ? () => stepInspector(1) : undefined}
      />

      <KeysSheet open={keysOpen} onClose={() => setKeysOpen(false)} />
    </div>
  );
}

function ReadView({
  chapterLabel,
  pieces,
  cursorId,
  rtl,
  fit,
  bookmarked,
  onCursor,
  onOpen,
  onBack,
  onPrevChapter,
  onNextChapter,
  onFit,
  onDirection,
  onBookmark,
}: {
  chapterLabel: string;
  pieces: Piece[];
  cursorId: string | null;
  rtl: boolean;
  fit: "width" | "height" | "page";
  bookmarked: boolean;
  onCursor: (id: string) => void;
  onOpen: (id: string) => void;
  onBack: () => void;
  onPrevChapter: () => void;
  onNextChapter: () => void;
  onFit: (fit: "width" | "height" | "page") => void;
  onDirection: () => void;
  onBookmark: () => void;
}) {
  const found = pieces.findIndex((piece) => piece.id === cursorId);
  const index = found < 0 ? 0 : found;
  const piece = pieces[index];
  if (!piece) return null;
  const src = pieceObjectUrl(piece.id);
  const go = (delta: number) => {
    const next = pieces[index + delta];
    if (next) onCursor(next.id);
    else if (delta > 0) onNextChapter();
    else if (delta < 0) onPrevChapter();
  };
  const fitClass =
    fit === "width"
      ? "w-full"
      : fit === "height"
        ? "max-h-stage w-auto"
        : "mx-auto max-h-stage w-full object-contain";

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button tone="quiet" onClick={onBack}>
            Library
          </Button>
          <span className="text-sm font-medium">{chapterLabel}</span>
          <Button tone="quiet" onClick={() => go(-1)}>
            {index <= 0 ? "Prev chapter" : "Previous"}
          </Button>
          <p className="text-sm text-muted tabular-nums">
            {index + 1} of {pieces.length}
          </p>
          <Button tone="quiet" onClick={() => go(1)}>
            {index >= pieces.length - 1 ? "Next chapter" : "Next"}
          </Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            tone="quiet"
            onClick={() => onFit(fit === "page" ? "width" : fit === "width" ? "height" : "page")}
          >
            {fit === "width" ? "Fit width" : fit === "height" ? "Fit height" : "Fit page"}
          </Button>
          <Button tone="quiet" onClick={onDirection}>
            {rtl ? "Right to left" : "Left to right"}
          </Button>
          <Button tone={bookmarked ? "primary" : "quiet"} onClick={onBookmark}>
            {bookmarked ? "Bookmarked" : "Bookmark"}
          </Button>
          <Button tone="quiet" onClick={() => onOpen(piece.id)}>
            Inspect
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-80 items-center justify-center rounded-lg bg-ink p-2">
        {src ? <img src={src} alt={piece.title} className={fitClass} /> : <div className="h-80 bg-raised" />}
        <button
          type="button"
          aria-label="Previous page"
          className={`absolute inset-y-0 w-1/4 ${rtl ? "right-0" : "left-0"}`}
          onClick={() => go(-1)}
        />
        <button
          type="button"
          aria-label="Next page"
          className={`absolute inset-y-0 w-1/4 ${rtl ? "left-0" : "right-0"}`}
          onClick={() => go(1)}
        />
      </div>
      <p className="truncate text-sm text-muted">{piece.title}</p>
    </div>
  );
}
