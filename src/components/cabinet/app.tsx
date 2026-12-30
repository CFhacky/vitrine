import { dialogFocus, revealDialogFocus } from "./dialog-focus";
import { useModalFocus } from "./use-modal-focus";
import { ReadLater } from "@/components/cabinet/read-later";
import { pageIndex as indexTargets } from "@/lib/page-targets";
import { recoverInterruptedRestore, withImportAccess, RestoreRecoveryError } from "@/lib/restore-recovery";
import { watchWaiting, changeWaiting, clearWithQueue, runLocalImport, runWaiting } from "@/lib/import-coordinator";
import { waitingEntries, type WaitingImport } from "@/lib/waiting-imports";
import { pagePlacements } from "@/lib/cabinet-audit";
import { copyHeldPage } from "@/lib/pdf-retention";
import { pageDigest } from "@/lib/page-digest";
import type { StudioChapter } from "@/lib/studio";
import { renderSpread, spreadLookup } from "@/lib/volume-spreads";
import { createMatterPage, MATTER_WIDTH, MATTER_HEIGHT, type Matter } from "@/lib/volume-matter";
import { editedStill } from "@/lib/page-rotation";
import { SeamReview } from "./seam-review";
import { Studio } from "./studio";
import { isBookArchive, importBookArchive, natural } from "@/lib/book-import";
import { useLibraryNavigation } from "./use-library-navigation";
import { ReadView } from "./reader";
import { ReleasePreview } from "./release-preview";
import { FolderImport } from "./folder-import";
import { SeriesDetails } from "./series-details";
import { useSeriesMetadata } from "./use-series-metadata";
import { filterSeries } from "@/lib/series-metadata";
import { BackupPanel } from "./backup-panel";
import { NewerVersionRequired, UpgradeRequired, upgradeCopiedCabinet, readyImportJournal, storageSession, holdPage, readImportArchive, readJournalSnapshot, confirmHeldPage, releasePage, replaceImportArchive, saveJobs, reconcileChapter, isCovered, type ChapterJob } from "@/lib/import-journal";
import * as Dialog from "@radix-ui/react-dialog";
import { fileSave, supported as supportsFilePicker } from "browser-fs-access";
import {
  Ban,
  ArrowLeft, Keyboard, LibraryBig, List, Plus,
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
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { AppearancePicker, CoverGallery, ReadingSpotlight, type ShelfOrder } from "@/components/cabinet/collection";
import { Button } from "@/components/cabinet/button";
import { EdgeReviewView } from "@/components/cabinet/edge-review";
import { Inspector } from "@/components/cabinet/inspector";
import { KeysSheet } from "@/components/cabinet/keys-sheet";
import { PdfExportDialog, type PdfMode, type PdfQuality, type PdfProgress } from "@/components/cabinet/pdf-dialog";
import { recordExport } from "@/lib/record-export";
import { ExportIssue, exportMessage } from "@/lib/export-issue";
import { streamZip64, type ArchiveFiles } from "@/lib/stream-archive";
import { SaveDesk } from "@/components/cabinet/save-desk";
import { appPath } from "@/lib/app-path";
import {
  UNSORTED_ID,
  addPiecesBatch,
  captureOriginal,
  bootCabinet,
  clearAllPieces,
  ensureShelf,
  getCabinetSnapshot,
  pieceBlob,
  pieceObjectUrl,
  removePieces,
  refreshForImport,
  restorePieces,
  useCabinet,
  type Piece,
  type PieceInput,
} from "@/lib/cabinet-store";
import { chapterPdf, type PdfOptions } from "@/lib/chapter-pdf";
import { CRAWL_DEPTH, descend, pushDescent, type Frame } from "@/lib/crawl";
import { buildSeriesManifest, publicationAddress, type ManifestChapter, type ManifestPage } from "@/lib/export-manifest";
import { zipStored, type NamedFile } from "@/lib/export-set";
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
  chapterLabel,
  chaptersInRange,
  parseRelease,
  newReleases,
  comicInfo,
  isCreditInsert,
  pageFile,
  pageIndex,
  pdfPartName,
  safeSegment,
  seriesTitle,
  storedChapterId,
  type Chapter,
  type Series,
} from "@/lib/library";
import { readProgress, createProgressWriter, type Progress } from "@/lib/progress";
import { SAVE_CHANNEL, isSaveReady } from "@/lib/save-channel";
import { detectSplitPairs, stitchPairBlob } from "@/lib/stitch-pages";
import { readImageFrames } from "@/lib/stream-frames";

const KEEP_LANES = 10;
const STREAM_CONCURRENCY = 14;
const CHAPTER_CONCURRENCY = 3;
const PREFETCH_AHEAD = 4;
const FLUSH_CHUNK_SIZE = 10;
const FRAME_TASKS_PER_CHAPTER = 4;
const MAX_CHAPTERS_PER_RUN = 500;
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

type FailedChapter = ChapterJob;
type ActiveChapter = { key: string; label: string; number: number | null; received: number; total: number };
type QuarantinedPage = {
  revision: string | undefined;
  id: string;
  rowKey: string;
  reason: string;
  previewUrl: string;
  input: PieceInput;
};

type BlockRules = Record<string, string[]>;
function readBlockedHashes(): BlockRules {
  try {
    const raw = JSON.parse(localStorage.getItem(BLOCKED_HASHES_KEY) ?? "{}");
    // Keep legacy rules available, but do not silently apply them across every series.
    if (Array.isArray(raw)) return { legacy: raw };
    return Object.fromEntries(Object.entries(raw).filter(([,v]) => Array.isArray(v) &&
      v.every(hash => typeof hash === "string" && hash.length === 16))) as BlockRules;
  } catch { return {}; }
}

function writeBlockedHashes(rules: BlockRules) {
  if (storageSession.aborted) return;
  try { localStorage.setItem(BLOCKED_HASHES_KEY, JSON.stringify(rules)); }
  catch { toast.error("Rule applies this session only. Browser storage unavailable."); }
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

async function pullImage(remote: string, referer: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mime: string }> {
  let last = "Could not keep that picture.";
  const query = referer
    ? `/api/image?url=${encodeURIComponent(remote)}&ref=${encodeURIComponent(referer)}`
    : `/api/image?url=${encodeURIComponent(remote)}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(appPath(query), { signal });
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
      signal.throwIfAborted();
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
  let selected = false;
  try {
    const handle = await fileSave(
      blob,
      { fileName, extensions: [".pdf"], mimeTypes: ["application/pdf"] },
      null,
      false,
      () => { selected = true; },
    );
    return handle ? "written" as const : "requested" as const;
  } catch (error) {
    // The picker callback runs before createWritable. Once the user chose
    // a destination, never redirect a failed write into Downloads.
    if (selected) {
      throw new ExportIssue("Could not save the PDF to the chosen file. Check permissions and free space, then retry.");
    }
    // browser-fs-access already requests a download on unsupported browsers.
    // A rejected picker must never trigger a second, unapproved destination.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ExportIssue("Could not start saving the PDF. Check browser permissions and try again.");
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
  fromChapter: string | null = null,
  toChapter: string | null = null,
): string[] {
  const menu = chapterQueue(first.pageUrl, first.follow);
  const candidates = menu.length ? menu : buildCrawlFallback(first);
  const index = candidates.findIndex((url) => canonicalPage(url) === canonicalPage(first.pageUrl));
  const releases = fromChapter === null ? candidates.slice(Math.max(0, index)) : candidates;
  return chaptersInRange(releases, fromChapter, toChapter).slice(0, MAX_CHAPTERS_PER_RUN);
}

function pieceMatchesQuery(piece: Piece, needle: string, shelfName: string): boolean {
  if (!needle) return true;
  return [shelfName, piece.title, piece.artist, piece.notes, piece.host, piece.tags.join(" "), piece.sourcePage]
    .join("\n")
    .toLowerCase()
    .includes(needle);
}

function StorageNotice({ message }: { message?: string }) {
  const [upgrading, setUpgrading] = useState(false);
  const [failure, setFailure] = useState("");
  const needsUpgrade = storageSession.reason instanceof UpgradeRequired;
  async function upgrade() {
    if (upgrading) return;
    setUpgrading(true);
    try {
      await upgradeCopiedCabinet();
      location.reload();
    } catch (error) {
      setFailure(error instanceof NewerVersionRequired
        ? error.message
        : "Upgrade could not finish. Close other Vitrine tabs and reload to check the library.");
      setUpgrading(false);
    }
  }
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alert.current?.focus({ preventScroll: true });
    alert.current?.scrollIntoView({ block: "start" });
  }, [failure]);
  const confirm = needsUpgrade && !failure;
  return (
    <main className="mx-auto max-w-xl space-y-5 p-5 text-base wrap-anywhere">
      <div ref={alert} role="alert" tabIndex={-1} className="space-y-3">
        <h1 className="text-xl font-semibold">{confirm ? "Upgrade a library copy" : "Library unavailable"}</h1>
        <p id="storage-guidance">{failure || (confirm
            ? "Older versions cannot open an upgraded library. Keep an untouched backup and use a separate profile copy. To stay on the earlier version, close this tab without upgrading."
            : storageSession.aborted
              ? storageSession.reason.message
              : message ?? "Vitrine could not open your library. Check browser storage and permissions.")}</p>
        <p>Editing is paused. Do not clear site data.</p>
      </div>
      <Button aria-describedby="storage-guidance" className="h-auto min-h-11 max-w-full py-2"
        disabled={upgrading} onClick={confirm ? upgrade : () => location.reload()}>
        {upgrading ? "Upgrading…" : confirm ? "Upgrade this copy" : "Reload Vitrine"}
      </Button>
    </main>
  );
}

export function CabinetApp() {
  const cabinet = useCabinet();
  const [state, setState] = useState<"checking" | "ready" | "failed" | "unavailable">("checking");
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    recoverInterruptedRestore().then(async result => {
      if (!active) return;
      if (result === "rolled-back") setMessage("Interrupted restore rolled back. Verify the cabinet before retrying.");
      if (result === "committed") setMessage("Recovered a completed restore. Verify the cabinet before continuing.");
      try {
        await bootCabinet();
        if (!active || getCabinetSnapshot().error !== null) return;
        await readyImportJournal();
        if (active) setState("ready");
      } catch {
        if (active) setState("unavailable");
      }
    }).catch(error => {
      if (!active) return;
      // Browser diagnostics can contain private storage keys. Show only
      // app-authored recovery guidance, including a safe quota remedy.
      setMessage(
        error instanceof RestoreRecoveryError
          ? error.message
          : error instanceof DOMException && error.name === "QuotaExceededError"
            ? "Storage quota exceeded. Free space and reload to finish restore recovery."
            : "Vitrine could not check for an interrupted restore. Check browser storage and permissions.",
      );
      setState("failed");
    });
    return () => { active = false; };
  }, []);
  // Unmount the entire editor, including portals and window shortcuts.
  // An inaccessible store is never an empty collection.
  if (storageSession.aborted || cabinet.error !== null || state === "unavailable")
    return <StorageNotice />;
  if (state === "checking") return <p role="status">Opening cabinet…</p>;
  if (state === "failed") return <StorageNotice message={message} />;
  return <>
    {message && <div role="status">{message} <button onClick={() => setMessage("")}>Dismiss</button></div>}
    <ReadyCabinet cabinet={cabinet} />
  </>;
}

// Read preferences only after recovery has reconciled the stores.
function ReadyCabinet({ cabinet }: { cabinet: ReturnType<typeof useCabinet> }) {
  const [url, setUrl] = useState(readStorageUrl);
  const [fromChapter, setFromChapter] = useState("");
  const [toChapter, setToChapter] = useState("");
  const [query, setQuery] = useState("");
  const [progress, setProgress] = useState<Progress>(readProgress);
  const [showImports, setShowImports] = useState(false);
  const [gallery, setGallery] = useState(true);
  const [activeShelf, setActiveShelf] = useState<string | null>(null);
  const [shelfOrder, setShelfOrder] = useState<ShelfOrder>("recent");
  const [savedCovers, setCovers] = useState<Record<string, string>>({});
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("vitrine-covers") || "{}");
      if (saved && typeof saved === "object") setCovers(saved);
    } catch { /* Invalid saved preferences can be replaced. */ }
  }, []);
  function chooseCover(shelfId: string, id?: string) {
    const next = { ...savedCovers };
    if (id) next[shelfId] = id;
    else delete next[shelfId];
    setCovers(next);
    try {
      localStorage.setItem("vitrine-covers", JSON.stringify(next));
      toast.success(id ? "Series cover updated." : "Default cover restored.");
    } catch { toast.message("Cover updated for this session only."); }
  }
  const handoffFocus = useModalFocus();
  const [keysOpen, setKeysOpen] = useState(false);

  // Import state
  const [folderBusy, setFolderBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [checkingSeries, setCheckingSeries] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState("");
  const [importDetail, setImportDetail] = useState("");
  const [activeChapters, setActiveChapters] = useState<Record<string, ActiveChapter>>({});
  const [failedChapters, setFailedChapters] = useState<FailedChapter[]>([]);
  const [waiting, setWaiting] = useState<WaitingImport[]>([]);
  const waitingRows = useMemo(() => waitingEntries(waiting), [waiting]);
  const queueCount = waiting.length;
  const queueRegion = useRef<HTMLElement>(null);
  const emptyNotice = useRef<HTMLParagraphElement>(null);
  const [announceEmpty, setAnnounceEmpty] = useState(false);
  const queueFocus = useRef<{ control: Element; row: HTMLElement; index: number } | null>(null);
  useLayoutEffect(() => {
    const before = queueFocus.current;
    queueFocus.current = null;
    if (!before) return;
    if (before.control.isConnected) {
      // A peer can reorder a focused button without firing a focus event.
      // Leave ordinary refreshes alone so the user can still scroll away.
      if (before.index !== Number(before.row.dataset.waitingRow) &&
          before.control === document.activeElement)
        before.control.scrollIntoView({ block: "nearest" });
      return;
    }
    if (document.activeElement !== document.body) return;
    // The keyed row survives promotion, but its Move first button does not.
    // If the entire request left, announce the next row without arming Remove.
    const rows = queueRegion.current?.querySelectorAll<HTMLElement>("[data-waiting-row]");
    const target = before.row.isConnected ? before.row :
      rows?.[Math.min(before.index, waiting.length - 1)] ?? emptyNotice.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [waiting]);
  const stopImport = useRef(false);
  const importAbortRef = useRef<AbortController | null>(null);
  const [remoteActive, setRemoteActive] = useState(false);
  function queueError(error: unknown) {
    toast.error(errorMessage(error, "Could not update waiting imports."));
  }
  async function processWaiting(job?: WaitingImport) {
    try {
      const result = await runWaiting(job, async request => {
        setShowImports(true);
        setFromChapter(request.from);
        setToChapter(request.to);
        const retain = await performImport(request.url, request.selected, false, request);
        if (retain) return "retain";
        return stopImport.current ? "stop" : "continue";
      });
      if (result === "queued") toast.message("Added to waiting imports.");
      if (result === "duplicate") toast.message("Already queued.");
      if (result === "busy") toast.message("An import is already running.");
    } catch (error) { queueError(error); }
  }
  const busy = useRef(false);

  // Library / chapter interaction state
  const [selectedChapters, setSelectedChapters] = useState<Set<string>>(new Set());
  const [expandedChapter, setExpandedChapter] = useState<string | null>(null);
  const [pickedPages, setPickedPages] = useState<Set<string>>(new Set());
  const [openPieceId, setOpenPieceId] = useState<string | null>(null);
  const [reading, setReading] = useState<{key:string; list?:string[]} | null>(null);
  const readingChapterKey = reading?.key;
  const navigation = useLibraryNavigation(!!reading, activeShelf, gallery, !!query.trim());
  function setReadingChapterKey(key: string | null, list?: string[]) {
    setReading(key === null ? null : {key,list});
  }
  const [edgeReviewShelfId, setEdgeReviewShelfId] = useState<string | null>(null);
  const [cursorPieceId, setCursorPieceId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [stitching, setStitching] = useState(false);

  // Quarantine & perceptual blocklist state
  const [quarantined, setQuarantined] = useState<Record<string, QuarantinedPage[]>>({});
  const [quarantineOpen, setQuarantineOpen] = useState<Set<string>>(new Set());
  const [blockedHashes, setBlockedHashes] = useState<BlockRules>(readBlockedHashes);
  const blockedHashesRef = useRef<BlockRules>(blockedHashes);
  blockedHashesRef.current = blockedHashes;

  // Export & undo state
  const [pdfDialogOpen, setPdfDialogOpen] = useState(false);
  const [pdfError, setPdfError] = useState<string>();
  const [pdfProgress, setPdfProgress] = useState<PdfProgress>();
  const makingPdf = !!pdfProgress;
  const [handoff, setHandoff] = useState<{ label: string; files: ArchiveFiles; ids: string[] } | null>(null);
  const [framed, setFramed] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [undoCount, setUndoCount] = useState(0);

  const dismissedRef = useRef<Set<string>>(new Set());
  const undoStack = useRef<{ rows: { piece: Piece; blob: Blob }[]; removeIds?: string[] }[]>([]);
  const anchorPageIndex = useRef<number | null>(null);
  const dragDepth = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const saveListener = useRef<((event: MessageEvent) => void) | null>(null);
  const [saveProgress] = useState(() => createProgressWriter(progress, undefined, (saved) => {
    const id = "reader-progress-save";
    if (saved) toast.success("Reading progress saved.", { id, duration: 3000 });
    else toast.error(
      "Reading progress is only in this tab. Check browser storage and turn a page to retry before closing.",
      { id, duration: Infinity, closeButton: true },
    );
  }));
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const gatherRef = useRef<(target?: string) => Promise<void>>(async () => {});
  const actRef = useRef<(command: Command, target: EventTarget | null) => boolean>(() => false);

  useEffect(() => {
    const unwatch = watchWaiting((rows, active) => {
      const control = document.activeElement;
      const row = control?.closest<HTMLElement>("[data-waiting-row]");
      queueFocus.current = control && row && queueRegion.current?.contains(row)
        ? { control, row, index: Number(row.dataset.waitingRow) } : null;
      if (rows.length || queueFocus.current) setAnnounceEmpty(!rows.length);
      setWaiting(rows);
      setRemoteActive(active);
    }, () => toast.warning("Saved import queue unavailable."));
    setFramed(window.parent !== window);
    try {
      localStorage.removeItem(DISMISSED_KEY);
    } catch {
      // Ignore storage restrictions.
    }
    return () => {
      stopImport.current = true;
      importAbortRef.current?.abort();
      unwatch();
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
      if (event.defaultPrevented || isEditableTarget(event.target) ||
          document.querySelector('[role="dialog"]')) return;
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
      if (event.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      const command = matchKey(event);
      if (document.querySelector(".vr") && command &&
        !["close","help","nextChapter","prevChapter"].includes(command.id)) return;
      if (!command) return;
      if (isEditableTarget(event.target) && !runsWhileTyping(command.id)) return;
      if (isControlTarget(event.target) && (command.id === "open" || command.id === "mark")) return;
      // Matching a key does not mean this view handles it. Preserve native
      // scrolling, selection and browser shortcuts unless we act on it.
      if (actRef.current(command, event.target)) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const visibleId = useMemo(() => indexTargets(cabinet.pieces), [cabinet.pieces]);
  const covers = useMemo(() => Object.fromEntries(
    Object.entries(savedCovers).map(([shelf, id]) => [shelf, visibleId(id)]),
  ), [savedCovers, visibleId]);
  const visibleHistory = useMemo(() => [...new Set(progress.history.map(visibleId))], [progress.history, visibleId]);
  const seen = useMemo(() => new Set(progress.seen.map(visibleId)), [progress.seen, visibleId]);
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

  const fullLibrary = useMemo(
    () => buildLibrary(cabinet.pieces, cabinet.shelves, seen, UNSORTED_ID),
    [cabinet.pieces, cabinet.shelves, seen],
  );
  const metadata = useSeriesMetadata(fullLibrary);
  const seriesList = useMemo(() => {
    if (!query.trim()) return fullLibrary;
    const matches = new Set(filteredPieces.map(p => p.id));
    return filterSeries(fullLibrary, metadata.records, query, matches, visibleId);
  }, [query, filteredPieces, fullLibrary, metadata.records, visibleId]);
  const readingOrder = useMemo(() => fullLibrary.flatMap(s => s.chapters), [fullLibrary]);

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
    () => (readingChapterKey ? readingOrder.find((item) => item.key === readingChapterKey) ?? null : null),
    [readingOrder, readingChapterKey],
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

  // Merging storage after a bookmark edit can replace seen and history.
  // Only a real reader transition should move the shared resume position.
  const lastVisit = useRef<{ chapter: string; page: string } | null>(null);
  useEffect(() => {
    if (!readingChapter || !cursorPieceId) {
      lastVisit.current = null;
      return;
    }
    if (lastVisit.current?.chapter === readingChapter.key && lastVisit.current.page === cursorPieceId) return;
    lastVisit.current = { chapter: readingChapter.key, page: cursorPieceId };
    const current = progressRef.current;
    if (seen.has(cursorPieceId) && visibleId(current.history[0]) === cursorPieceId) return;
    const next: Progress = {
      ...current,
      seen: current.seen.includes(cursorPieceId) ? current.seen : [...current.seen, cursorPieceId],
      history: [cursorPieceId, ...current.history.filter((id) => id !== cursorPieceId)].slice(0, 60),
      page: { ...current.page, [readingChapter.key]: cursorPieceId },
    };
    const saved = saveProgress(next);
    progressRef.current = saved;
    setProgress(saved);
    const index = readingPieces.findIndex((piece) => piece.id === cursorPieceId);
    const upcoming = readingPieces[index + 1];
    const src = upcoming ? pieceObjectUrl(upcoming.id) : null;
    if (src) {
      const preload = new Image();
      preload.src = src;
    }
  }, [cursorPieceId, readingChapter, readingPieces, seen, visibleId, saveProgress]);

  function remember(next: Progress) {
    if (storageSession.aborted) return;
    const saved = saveProgress(next);
    progressRef.current = saved;
    setProgress(saved);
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

  const heldUrls = useRef(new Set<string>());

  useEffect(() => {
    let mounted = true;
    const urls = heldUrls.current;
    void readJournalSnapshot().then(({ jobs, quarantine, revisions }) => {
      if (!mounted) return;
      setFailedChapters(jobs.filter(job => job.state !== "complete"));
      const entries: Record<string, QuarantinedPage[]> = {};
      for (const page of quarantine) {
        const previewUrl = URL.createObjectURL(page.input.blob);
        urls.add(previewUrl);
        (entries[page.rowKey] ??= []).push({ ...page, previewUrl, revision: revisions.get(page.id) });
      }
      setQuarantined(entries);
    }).catch(() => toast.error("Could not load import history. Check browser storage."));
    return () => {
      mounted = false;
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  async function addQuarantined(rowKey: string, reason: string, input: PieceInput) {
    const id = JSON.stringify([rowKey, input.imageUrl]);
    const revision = await holdPage({ id, rowKey, reason, input });
    const previewUrl = URL.createObjectURL(input.blob);
    heldUrls.current.add(previewUrl);
    const entry: QuarantinedPage = { id, rowKey, reason, input, previewUrl, revision };
    setQuarantined(current => ({
      ...current, [rowKey]: [...(current[rowKey] ?? []).filter(page => page.id !== id), entry],
    }));
  }

  async function clearAllQuarantined() {
    await replaceImportArchive({ jobs: [], quarantine: [] });
    for (const url of heldUrls.current) URL.revokeObjectURL(url);
    heldUrls.current.clear();
    setQuarantined({});
    setQuarantineOpen(new Set());
  }

  async function restoreQuarantined(item: QuarantinedPage) {
    try {
      // Keep the move out of a peer's cabinet/journal read pair. Refresh
      // the active placements inside the lock before checking for duplicates.
      await withImportAccess(async () => {
        await refreshForImport();
        const input = await copyHeldPage(item.input);
        await confirmHeldPage(item.id, item.revision);
        const [saved] = await addPiecesBatch([input]);
        // A duplicate URL says nothing about the saved bytes, history or PDF.
        // Release only after this restore actually committed its own record.
        if (!saved) {
          throw new Error("Another page already uses this address. Move it to another shelf, then retry. The held page is safe.");
        }
        await releasePage(item.id, item.revision);
      }, true);
      URL.revokeObjectURL(item.previewUrl);
      heldUrls.current.delete(item.previewUrl);
      setQuarantined(current => ({
        ...current, [item.rowKey]: (current[item.rowKey] ?? []).filter(entry => entry.id !== item.id || entry.revision !== item.revision),
      }));
      toast.success(`Restored ${item.input.title}.`);
    } catch (err) {
      toast.error(errorMessage(err, "Could not restore page."));
    }
  }

  async function processChapterPage(
    page: GatherResult,
    shelfId: string,
    seriesName: string,
    existingImageUrls: Set<string>,
    job: ChapterJob,
    edgeHashes: Map<string, { pieceId: string | null; chapterKey: string }>,
    edgeDHashes: Map<string, { pieceId: string | null; chapterKey: string }>,
    recurringCreditHashes: Set<string>,
    recurringCreditDHashes: Set<string>,
    parentSignal: AbortSignal,
  ): Promise<{ saved: number; creditsDropped: number }> {
    // A rejected write must also wake a reader waiting for network data.
    // Limit that cancellation to this chapter, preserving waiting jobs.
    const failedWrite = new AbortController();
    const signal = AbortSignal.any([parentSignal, failedWrite.signal]);
    const chapNum = chapterNumber(page.pageUrl, page.title);
    const chapKey = chapterId(page.pageUrl, page.title) || page.pageUrl;
    const rowKey = `${shelfId}\n${chapKey}`;
    const label = chapterLabel(page.pageUrl, page.title) ?? chapterLabelFromUrl(page.pageUrl);
    // Keep positions from the original inventory when retrying only missing pages.
    const inventory = [...new Map(page.images.filter(isChapterImage).map(image => [image.url, image])).values()];
    const positions = new Map(inventory.map((image, index) => [image.url, index]));
    const candidates = inventory.filter(image =>
      !dismissedRef.current.has(image.url) && !existingImageUrls.has(image.url));
    job.label = label;
    const expected = inventory.map(image => image.url);
    // An interrupted import can have committed pages that the journal still
    // marks as missing. Never mix them with a different source revision.
    if (job.expected.length && (job.expected.length !== expected.length ||
        job.expected.some((url, index) => url !== expected[index]))) {
      job.missing = job.expected.filter(url => !existingImageUrls.has(url));
      throw new Error("Source inventory or page order changed. Retry when the original pages are available.");
    }
    job.expected = expected;
    job.missing = expected.filter(url => !existingImageUrls.has(url));
    await saveJobs([job]);
    if (!candidates.length) return { saved: 0, creditsDropped: 0 };

    const total = candidates.length;
    let received = 0;
    let totalSaved = 0;
    let creditsDropped = 0;
    let pendingBatch: PieceInput[] = [];
    let flushChain: Promise<void> = Promise.resolve();
    let writeError: unknown;
    const failWrite = (error: unknown) => {
      if (failedWrite.signal.aborted) return;
      writeError = error ?? new Error("Could not save chapter.");
      failedWrite.abort();
    };
    const edgeTasks = new Set<Promise<void>>();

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
        if (writeError) return;
        const saved = await addPiecesBatch(items);
        for (const piece of saved) existingImageUrls.add(piece.imageUrl);
        totalSaved += saved.length;
      }).catch(failWrite);
    };

    const handleFrame = async (index: number, image: GatheredImage, bytes: Uint8Array, mime: string) => {
      if (stopImport.current || signal.aborted) return;
      if (dismissedRef.current.has(image.url)) return;

      // Blob takes a snapshot. Reuse the existing view, including its
      // offset, unless it is backed by shared memory.
      const view = bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : Uint8Array.from(bytes);
      const blob = new Blob([view], { type: mime });
      const finalMime = mime;
      const sourceDigest = await sha256Hex(bytes);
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
          sourceDigest,
          blob,
          order: (chapNum ?? 0) * 100_000 + (pageNum ?? index + 1),
        };
      };

      const quarantine = async (reason: string, input: PieceInput) => {
        if (signal.aborted) return;
        try {
          await addQuarantined(rowKey, reason, input);
          existingImageUrls.add(input.imageUrl);
        } catch (error) {
          failWrite(error);
        }
      };
      const isEdge = index === 0 || index >= inventory.length - 4;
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
          await quarantine(creditReason(width, height, light, strip, brand), buildPieceInput());
          return;
        }
        const sha = sourceDigest;
        if (stopImport.current || signal.aborted) return;
        if (sha) {
          if (recurringCreditHashes.has(sha)) {
            creditsDropped += 1;
            await quarantine("recurring credit", buildPieceInput());
            return;
          }
          const prior = edgeHashes.get(sha);
          if (prior && prior.chapterKey !== chapKey) {
            recurringCreditHashes.add(sha);
            edgeHashes.delete(sha);
            creditsDropped += 1;
            await quarantine("recurring credit", buildPieceInput());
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
          if (matchesAnyDHash(dhash, blockedHashesRef.current[shelfId] ?? [])) {
            creditsDropped += 1;
            await quarantine("blocked hash", buildPieceInput());
            return;
          }
          if (matchesAnyDHash(dhash, recurringCreditDHashes)) {
            creditsDropped += 1;
            await quarantine("similar credit", buildPieceInput());
            return;
          }
          const priorD = [...edgeDHashes.entries()].find(
            ([existingHash, info]) =>
              info.chapterKey !== chapKey && matchesAnyDHash(dhash, [existingHash]),
          );
          if (priorD) {
            const [matchedHash] = priorD;
            recurringCreditDHashes.add(matchedHash);
            recurringCreditDHashes.add(dhash);
            edgeDHashes.delete(matchedHash);
            creditsDropped += 1;
            await quarantine("similar credit", buildPieceInput());
            return;
          }
          if (!edgeDHashes.has(dhash)) edgeDHashes.set(dhash, { pieceId: null, chapterKey: chapKey });
        }
      }

      // Preserve the acquired bytes. Generate resized derivatives only at export.
      if (stopImport.current || signal.aborted) return;
      pendingBatch.push(buildPieceInput());

      if (pendingBatch.length >= FLUSH_CHUNK_SIZE) {
        const chunk = pendingBatch;
        pendingBatch = [];
        flushBatch(chunk);
      }
    };

    const enqueueFrame = (index: number, image: GatheredImage, bytes: Uint8Array, mime: string) => {
      const task = handleFrame(positions.get(image.url) ?? index, image, bytes, mime).catch((error) => {
        if (error instanceof DOMException && error.name === "QuotaExceededError") failWrite(error);
      });
      edgeTasks.add(task);
      void task.then(() => edgeTasks.delete(task));
      return task;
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
          const receivedIndices = new Set<number>();
          for await (const frame of readImageFrames(response.body, signal)) {
            if (stopImport.current || signal.aborted) break;
            const image = candidates[frame.header.index];
            if (!image || image.url !== frame.header.url || receivedIndices.has(frame.header.index)) continue;
            receivedIndices.add(frame.header.index);
            received += 1;
            setRowProgress(received);
            if (frame.header.error || frame.bytes.length === 0) {
              continue;
            }
            const mime = sniffImageMime(frame.bytes) ?? (frame.header.mime || "image/jpeg");
            enqueueFrame(frame.header.index, image, frame.bytes, mime);
            // Bound the work waiting on hashes, edge probes and storage.
            if (edgeTasks.size >= FRAME_TASKS_PER_CHAPTER) await Promise.race(edgeTasks);
            await flushChain;
            if (writeError) break;
          }
        }
      } catch {
        // Reconcile against the full inventory after draining all accepted frames.
      }

      if (!streamed && !stopImport.current && !signal.aborted) {
        let cursor = 0;
        const worker = async () => {
          while (cursor < candidates.length && !stopImport.current && !signal.aborted && !writeError) {
            const index = cursor;
            cursor += 1;
            const image = candidates[index];
            if (!image) continue;
            try {
              const got = await pullImage(image.url, page.pageUrl, signal);
              received += 1;
              setRowProgress(received);
              await enqueueFrame(index, image, got.bytes, got.mime);
              await flushChain;
            } catch {
              received += 1;
              setRowProgress(received);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(KEEP_LANES, candidates.length) }, () => worker()));
      }

      await Promise.all(edgeTasks);
      if (pendingBatch.length > 0) {
        const tail = pendingBatch;
        pendingBatch = [];
        flushBatch(tail);
      }
      await flushChain;

      if (failedWrite.signal.aborted) {
        job.missing = job.expected.filter(url => !existingImageUrls.has(url));
        throw writeError;
      }

      return { saved: totalSaved, creditsDropped };
    } finally {
      clearRowProgress();
    }
  }

  async function runImport(target = url, explicitQueue?: string[], repair = false, range?: WaitingImport) {
    const next = target.trim();
    if (!next && (!explicitQueue || explicitQueue.length === 0)) {
      toast.message("Paste a public chapter or gallery address first.");
      setShowImports(true);
      requestAnimationFrame(() => document.getElementById("page-url")?.focus());
      return;
    }

    if (!explicitQueue?.length) {
      try {
        chaptersInRange([], parseRelease(range?.from ?? fromChapter), parseRelease(range?.to ?? toChapter));
      } catch (error) {
        toast.error(errorMessage(error, "Check the release range."));
        return;
      }
    }
    // Repair and retry rely on existing journal records. Do not downgrade a
    // repair into an ordinary import when another tab owns the worker.
    if (repair || (explicitQueue && !range)) {
      try { await runLocalImport(() => performImport(next, explicitQueue, repair)); }
      catch (error) { queueError(error); }
      return;
    }
    await processWaiting(range ?? {url:next, from:fromChapter, to:toChapter});
  }

  async function performImport(next: string, explicitQueue?: string[], repair = false, range?: WaitingImport) {
    let journaled = false;
    busy.current = true;
    stopImport.current = false;
    const abortController = new AbortController();
    importAbortRef.current = abortController;
    const discover = (address: string, timeout = 30_000) => {
      const cancel = AbortSignal.any([abortController.signal, AbortSignal.timeout(timeout)]);
      cancel.throwIfAborted();
      return Promise.race([
        gatherPage({ data: { url: address }, signal: cancel }),
        new Promise<never>((_, reject) => {
          cancel.addEventListener("abort", () => reject(cancel.reason), { once: true });
        }),
      ]);
    };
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
        const fromNum = parseRelease(range?.from ?? fromChapter);
        const toNum = parseRelease(range?.to ?? toChapter);
        firstPage = await discover(next);
        if (stopImport.current || abortController.signal.aborted) return true;
        queue = resolveImportQueue(firstPage, fromNum, toNum);
        if (queue.length === 0) {
          setImportStatus("Nothing in range");
          setImportDetail("No chapters matched your From / To range.");
          toast.message("No chapters matched your From / To range.");
          return;
        }
      }

      const seedPage = firstPage ?? (await discover(queue[0] ?? next));
      if (stopImport.current || abortController.signal.aborted) return true;

      const archive = await readImportArchive();
      const previous = new Map(archive.jobs.map(job => [canonicalPage(job.url), job]));
      if (repair) {
        const entry = previous.get(canonicalPage(next));
        if (!entry || canonicalPage(seedPage.pageUrl) !== canonicalPage(next))
          throw new Error("Repair stopped. Source or import record changed.");
        const found = [...new Set(seedPage.images.filter(isChapterImage).map(img => img.url))];
        if (found.length !== entry.expected.length || found.some((item,index) => item !== entry.expected[index]))
          throw new Error("Repair stopped. Source page order or inventory changed.");
        unmarkDismissed(entry.expected);
      }
      const knownShelf = explicitQueue ? previous.get(canonicalPage(queue[0] ?? next))?.shelfId : undefined;
      const shelf = getCabinetSnapshot().shelves.find(s => s.id === knownShelf)
        ?? await ensureShelf(seriesTitle(seedPage.title || seedPage.host || "Series"));
      const livePieces = getCabinetSnapshot().pieces;
      const placements = new Map<string, Set<string>>();
      const atSource = (url: string) => {
        const key = canonicalPage(url);
        if (!placements.has(key)) placements.set(key, new Set());
        return placements.get(key)!;
      };
      for (const piece of [...livePieces, ...archive.quarantine.map(page => page.input)]) {
        for (const page of pagePlacements(piece)) {
          if (page.shelfId === shelf.id && page.imageUrl) atSource(page.sourcePage).add(page.imageUrl);
        }
      }
      queue = [...new Map(queue.map(url => [canonicalPage(url), url])).values()];
      const plans = new Map<string, ChapterJob>();
      for (const address of queue) {
        const key = canonicalPage(address);
        const prior = previous.get(key);
        if (prior && prior.shelfId === shelf.id && isCovered(prior, atSource(key))) continue;
        // Never infer completion from one saved page or an older unverified library.
        plans.set(key, {
          url: prior?.url ?? address, shelfId: shelf.id, label: prior?.label ?? chapterLabel(address) ?? chapterLabelFromUrl(address),
          expected: prior?.expected ?? [], missing: prior?.missing ?? [],
          state: "pending", reason: "Interrupted or awaiting import",
        });
      }
      await saveJobs([...plans.values()]);
      journaled = true;
      if (abortController.signal.aborted) return;

      const prefetched = new Map<string, Promise<GatherResult>>();
      const seedKey = canonicalPage(seedPage.pageUrl);
      prefetched.set(seedKey, Promise.resolve(seedPage));

      const schedulePrefetch = (fromIndex: number) => {
        for (let offset = 1; offset <= PREFETCH_AHEAD; offset += 1) {
          const targetUrl = queue[fromIndex + offset];
          if (!targetUrl) continue;
          const key = canonicalPage(targetUrl);
          if (prefetched.has(key)) continue;
          if (!plans.has(key)) continue;
          const task = discover(targetUrl, 25_000);
          // Catch before the worker awaits a rejected prefetch.
          void task.catch(() => prefetched.delete(key));
          prefetched.set(key, task);
        }
      };

      const updateSummaryLine = () => {
        setImportStatus(`Importing (${chaptersProcessed}/${queue.length})`);
        setImportDetail(
          `${chaptersSaved} chapters · ${totalSaved} pages saved${totalDropped > 0 ? ` · ${totalDropped} held for review` : ""}${skippedExisting > 0 ? ` · ${skippedExisting} already saved` : ""}`,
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

          const label = chapterLabel(pageUrl) ?? chapterLabelFromUrl(pageUrl);
          const job = plans.get(canonicalPage(pageUrl));
          if (!job) {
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
              page = await (promise ?? discover(pageUrl, 25_000));
              prefetched.delete(key);
            } catch (err) {
              prefetched.delete(canonicalPage(pageUrl));
              if (abortController.signal.aborted) break;
              lastError = err;
              if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
            }
          }

          if (stopImport.current || abortController.signal.aborted) break;
          if (!page) {
            chaptersProcessed += 1;
            job.label = label;
            job.reason = errorMessage(lastError, "Could not read chapter.");
            job.state = "unverified";
            await saveJobs([job]);
            failures.push(job);
            updateSummaryLine();
            continue;
          }

          const accounted = atSource(page.pageUrl);
          let outcome: ChapterJob;
          try {
            const result = await processChapterPage(
              page, shelf.id, shelf.name, accounted, job, edgeHashes, edgeDHashes,
              recurringCreditHashes, recurringCreditDHashes, abortController.signal,
            );
            totalSaved += result.saved;
            totalDropped += result.creditsDropped;
            if (result.saved > 0) chaptersSaved += 1;
            outcome = reconcileChapter(job, accounted);
          } catch (error) {
            outcome = { ...job, state: "incomplete", reason: errorMessage(error, "Could not save chapter.") };
          }
          await saveJobs([outcome]);
          if (outcome.state !== "complete") failures.push(outcome);
          chaptersProcessed += 1;
          updateSummaryLine();
        }
      };

      const workers = Math.min(CHAPTER_CONCURRENCY, queue.length);
      const results = await Promise.allSettled(Array.from({ length: workers }, () => chapterWorker()));
      for (const result of results) if (result.status === "rejected") throw result.reason;
      const summaryParts = [
        `Saved ${totalSaved} pages across ${chaptersSaved} chapter${chaptersSaved === 1 ? "" : "s"}`,
      ];
      if (skippedExisting > 0) summaryParts.push(`${skippedExisting} already saved`);
      if (totalDropped > 0) summaryParts.push(`${totalDropped} held for review`);
      if (failures.length > 0) summaryParts.push(`${failures.length} failed`);
      const summary = `${summaryParts.join(" · ")}.`;
      setImportStatus(stopImport.current ? "Import stopped" : failures.length ? "Import incomplete" : "Import finished");
      setImportDetail(summary);
      if (failures.length || stopImport.current) toast.warning(summary);
      else toast.success(summary);
    } catch (error) {
      if (!stopImport.current) {
        const msg = errorMessage(error, "Could not import that address.");
        setImportStatus("Import failed");
        setImportDetail(msg);
        toast.error(msg);
      }
      return !journaled;
    } finally {
      try {
        const { jobs } = await readImportArchive();
        setFailedChapters(jobs.filter(job => job.state !== "complete"));
      } catch {
        if (!storageSession.aborted) toast.error("Could not verify the import history.");
      }
      // Discovery may exit before a chapter summary is available.
      if (abortController.signal.aborted) setImportStatus("Import stopped");
      importAbortRef.current = null;
      busy.current = false;
      setActiveChapters({});
      setImporting(false);
    }
  }

  gatherRef.current = (target) => runImport(target);

  async function importFiles(files: File[]) {
    try { await runLocalImport(() => saveFiles(files)); }
    catch (error) { queueError(error); }
  }

  async function saveFiles(files: File[]) {
    const isPdf = (file:File) => /\.pdf$/i.test(file.name);
    const books = files.filter(file => isBookArchive(file) || isPdf(file));
    if (books.length) {
      setShowImports(true);
      if (busy.current) { toast.message("Finish the active import before adding a book."); return; }
      busy.current = true;
      stopImport.current = false;
      setImporting(true);
      const abort = new AbortController();
      importAbortRef.current = abort;
      try {
        for (const file of books) {
          setImportStatus("Opening " + file.name);
          setImportDetail("");
          try {
            const result = isPdf(file)
              ? await (await import("@/lib/pdf-import")).importPdf(file, abort.signal,
                  (index,total) => setImportStatus("Rendering PDF page " + index + " of " + total))
              : await importBookArchive(file, abort.signal);
            const report = result.title + " / " + result.chapters + (result.chapters === 1 ? " chapter" : " chapters") + " / " + result.saved + (result.saved === 1 ? " page saved" : " pages saved") + " / " + result.skipped + " skipped";
            setImportStatus(report);
            toast.message(report);
          } catch(error) {
            const report = abort.signal.aborted ? (isPdf(file) ? "PDF import cancelled" : "Archive import cancelled") : errorMessage(error, "Could not read book.");
            setImportStatus(report);
            toast.error(report);
          }
          if (stopImport.current) break;
        }
      } finally {
        importAbortRef.current = null;
        busy.current = false;
        setImporting(false);
      }
      if (stopImport.current) return;
      files = files.filter(file => !isBookArchive(file) && !isPdf(file));
      if (!files.length) return;
    }
    const accepted = files.filter((file) => LOCAL_TYPES.has(file.type) && file.size <= 12 * 1024 * 1024);
    let skipped = files.length - accepted.length;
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
        const bitmap = await createImageBitmap(file);
        const fitted = { width: bitmap.width, height: bitmap.height, mime: file.type, blob: file };
        bitmap.close();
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
          sourceDigest: await pageDigest(file),
          blob: fitted.blob,
          order: index,
        });
      } catch {
        skipped += 1;
      }
    }
    const saved = await addPiecesBatch(inputs);
    if (saved.length > 0) {
      toast.success(`Filed ${saved.length} picture${saved.length === 1 ? "" : "s"}.`);
    }
    if (skipped > 0) toast.error(`${skipped} file${skipped === 1 ? "" : "s"} skipped.`);
  }

  async function* archiveFilesForPieces(list: Piece[], fallbackSeries: string, assembly?: StudioChapter[], includeAddresses = false, matter?: Matter, signal?: AbortSignal, readBlob = pieceBlob): AsyncGenerator<NamedFile> {
    // A stored chapter can span multiple source URLs. Keep Studio's exact
    // boundaries and page order, including custom placements.
    const spreads = spreadLookup(assembly ?? []);
    const placements = new Map<string, StudioChapter>();
    for (const chapter of assembly ?? [])
      for (const page of chapter.pieces) placements.set(page.id, chapter);
    const groups = new Map<string, Piece[]>();
    for (const piece of list) {
      const key = placements.get(piece.id)?.key ?? `${piece.shelfId}\n${piece.sourcePage || piece.id}`;
      const group = groups.get(key);
      if (group) group.push(piece);
      else groups.set(key, [piece]);
    }
    const bySeries = new Map<string, ManifestChapter[]>();

    // A series can cross 999 even when only two chapters were selected.
    const widths = new Map<string, number>();
    const sections = Array.from(groups, ([key, group]) => {
      signal?.throwIfAborted();
      const chapter = placements.get(group[0].id);
      const ordered = chapter ? group : [...group].sort((a, b) => {
        const left = pageIndex(a.title);
        const right = pageIndex(b.title);
        if (left !== null && right !== null && left !== right) return left - right;
        return a.order - b.order || a.savedAt - b.savedAt;
      });
      const source = chapter?.sourcePage ?? key.split("\n").slice(1).join("\n");
      const series = shelfNames.get(ordered[0]?.shelfId ?? "") || fallbackSeries;
      const number = chapter ? chapter.number : chapterNumber(source, ordered[0]?.title ?? "");
      if (!assembly && number !== null) {
        widths.set(series, Math.max(widths.get(series) ?? 3, String(Math.floor(number)).length));
      }
      return { chapter, ordered, source, series, number };
    });

    // Compare full paths as well as folder names. "12.1/" sorts before
    // "12/" as text, while a numeric filename sort may put it before "12A".
    // Use Studio's ordinal prefix only for series whose order would change.
    const prefixSeries = new Set<string>();
    const prior = new Map<string, string>();
    const paths = new Set<string>();
    const folders = sections.map(({ chapter, ordered, source, series, number }, index) => {
      const release = chapterLabel("", chapter?.label) ?? chapterLabel(source, ordered[0]?.title) ?? "Section " + (index + 1);
      const folder = chapterFolder(number, release, widths.get(series));
      if (!assembly) {
        const name = safeSegment(folder);
        const path = (safeSegment(series) + "/" + name).toLowerCase();
        if (paths.has(path)) throw new ExportIssue("Duplicate output paths. Save these chapters individually.");
        paths.add(path);
        const previous = prior.get(series);
        if (previous && (previous + "/" > name + "/" || natural.compare(previous, name) > 0)) prefixSeries.add(series);
        prior.set(series, name);
      }
      return folder;
    });

    for (const [index, { chapter, ordered, source, series, number }] of sections.entries()) {
      signal?.throwIfAborted();
      const sequence = index + 1;
      // A four-digit prefix followed by "-" tells both importers to keep
      // a Studio volume together. Ordinary chapters must accept later inserts.
      const prefix = assembly || prefixSeries.has(series)
        ? String(sequence).padStart(Math.max(4, String(groups.size).length), "0") + (assembly ? "-" : "_")
        : "";
      const folder = prefix + folders[index];
      // Use a consistent width for readers that sort filenames as strings.
      const sheetCount = ordered.length - (chapter?.spreads?.length ?? 0)
        + Number(sequence === 1 && !!matter?.front.trim())
        + Number(sequence === groups.size && !!matter?.back.trim());
      const manifestPages: ManifestPage[] = [];
      async function* addTextPage(side: "front" | "back") {
        const text = matter?.[side].trim();
        if (!text) return;
        const blob = await createMatterPage(text);
        signal?.throwIfAborted();
        const index = manifestPages.length;
        const file = archivePath(series, folder, pageFile(index, blob.type, sheetCount));
        manifestPages.push({
          index:index+1, file, title:side === "front" ? "Front matter" : "Back matter",
          width:MATTER_WIDTH, height:MATTER_HEIGHT, mime:blob.type, bytes:blob.size,
          sha256:await pageDigest(blob), sourceUrl:"", generated:side,
        });
        yield { name:file, blob };
      }
      if (sequence === 1 && matter?.front) yield* addTextPage("front");

      for (const piece of ordered) {
        signal?.throwIfAborted();
        const index = manifestPages.length;
        if (!piece || spreads.ends.has(piece.id)) continue;
        const spread = spreads.starts.get(piece.id);
        if (spread && chapter) {
          const joined = await renderSpread(chapter, spread, readBlob);
          signal?.throwIfAborted();
          const { blob, width, height } = joined;
          const file = archivePath(series, folder, pageFile(index, blob.type, sheetCount));
          manifestPages.push({
            index:index+1, file, title:"Spread " + (index+1), width, height, mime:blob.type, bytes:blob.size,
            sha256:await pageDigest(blob), sourceUrl:"", spread:joined.spread,
          });
          yield {name:file,blob};
          continue;
        }
        const original = readBlob(piece.id);
        if (!original) throw new ExportIssue("Stored image missing. Repair this chapter before exporting.");
        const rotation = chapter?.rotations?.get(piece.id);
        const crop = chapter?.crops?.get(piece.id);
        const derived = rotation || crop ? await editedStill(original, rotation, crop) : undefined;
        const blob = derived?.blob ?? original;
        const mime = derived?.blob.type ?? piece.mime;
        const relPath = archivePath(series, folder, pageFile(index, mime, sheetCount));
        signal?.throwIfAborted();
        // Keep classic downloads available in non-secure browser contexts.
        const sha256 = globalThis.crypto?.subtle ? await pageDigest(blob) : "";
        manifestPages.push({
          index: index + 1,
          file: relPath,
          title: "Page " + (index + 1),
          width: derived?.width ?? piece.width,
          height: derived?.height ?? piece.height,
          mime,
          bytes: blob.size,
          ...(derived && { derivative: { clockwiseDegrees: rotation ?? 0, crop, originalSha256: await pageDigest(original) } }),
          sha256,
          sourceUrl: publicationAddress(piece.imageUrl, includeAddresses),
        });
        yield {name:relPath,blob};
      }

      if (sequence === groups.size && matter?.back) yield* addTextPage("back");
      if (!manifestPages.length) continue;
      const xml = comicInfo({
        series,
        number,
        title: assembly ? folder : folders[index],
        pageCount: manifestPages.length,
        web: publicationAddress(source, includeAddresses),
        pageWidth: manifestPages[0].width,
        pageHeight: manifestPages[0].height,
      });
      yield {
        name: archivePath(series, folder, "ComicInfo.xml"),
        blob: new Blob([xml], { type: "application/xml" }),
      };

      const listForSeries = bySeries.get(series) ?? [];
      listForSeries.push({
        number,
        folder: safeSegment(folder),
        sourcePage: publicationAddress(source, includeAddresses),
        pageCount: manifestPages.length,
        pages: manifestPages,
      });
      bySeries.set(series, listForSeries);
    }

    for (const [series, chapters] of bySeries) {
      const manifest = buildSeriesManifest({ series, chapters, preserveOrder: !!assembly || prefixSeries.has(series) });
      yield {
        name: `${safeSegment(series)}/manifest.json`,
        blob: new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" }),
      };
    }
  }

  function allowPartialExport(pages: {sourcePage: string}[]) {
    if (importing) {
      toast.message("Finish or stop the import before exporting.");
      return false;
    }
    const sources = new Set(pages.map(p => canonicalPage(p.sourcePage)));
    const incomplete = failedChapters.filter(job => sources.has(canonicalPage(job.url)));
    if (!incomplete.length) return true;
    const warning = incomplete.length === 1 ? "One selected chapter has unresolved imports."
      : incomplete.length + " selected chapters have unresolved imports.";
    return window.confirm(warning + " Export available pages anyway?");
  }

  async function openSave(list: Piece[], label: string, assembly?: StudioChapter[], includeAddresses = false, matter?: Matter) {
    if (!allowPartialExport(list)) return;
    if (assembly?.length && window.parent === window) {
      // Keep references to immutable originals at handoff, not rendered
      // copies. A picker cancellation should require no decoding or hashing.
      const originals = new Map(list.map(piece => [piece.id,pieceBlob(piece.id)]));
      const artwork = assembly.reduce((count,ch)=>count+ch.pieces.length-(ch.spreads?.length ?? 0),0);
      const text = Number(!!matter?.front.trim()) + Number(!!matter?.back.trim());
      setHandoff({
        label,
        ids:list.map(piece=>piece.id),
        files:{
          length:artwork + text + assembly.length + 1,
          produce:signal=>archiveFilesForPieces(list,"Vitrine",assembly,includeAddresses,matter,signal,id=>originals.get(id) ?? null),
        },
      });
      return;
    }
    // Framed handoffs cross a postMessage boundary and require cloneable
    // files. Non-Studio exports can also include more than one series.
    const files: NamedFile[] = [];
    try {
      for await(const file of archiveFilesForPieces(list, "Vitrine", assembly, includeAddresses, matter)) files.push(file);
      if (new Set(files.map(f=>f.name.toLowerCase())).size !== files.length)
        throw new ExportIssue("Duplicate output paths. Save these chapters individually.");
    } catch(error) {
      toast.error(exportMessage(error, "Could not prepare export. Check the original pages and retry."));
      return;
    }
    if (files.length === 0) {
      toast.error("Those pictures are not in this browser anymore.");
      return;
    }
    setHandoff({ label, files, ids: list.map(p => p.id) });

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

  async function exportChaptersPdf(chosenKeys: Set<string>, mode: PdfMode, quality: PdfQuality, volume?: { chapters: StudioChapter[]; title: string; print?: PdfOptions["print"]; matter?: Matter }, stream = false) {
    const chosen = volume ? volume.chapters.map(ch => ({...ch,seriesName:volume.title})) : allChapters
      .filter((item) => chosenKeys.has(item.key))
      .sort((a, b) => {
        if (a.seriesName !== b.seriesName) return a.seriesName.localeCompare(b.seriesName);
        return 0;
      });
    const sources = volume ? [...chosen, ...volume.chapters.flatMap(ch => ch.pieces)] : chosen;
    if (chosen.length === 0 || makingPdf || !allowPartialExport(sources)) return;
    setPdfError(undefined);
    const options: PdfOptions | undefined =
      quality === "balanced"
        ? { maxWidth: 1600, jpegQuality: 0.88 }
        : quality === "compact"
          ? { maxWidth: 1200, jpegQuality: 0.82 }
          : undefined;
    // A batch may span series, even inside a single ten-chapter part.
    // Keep each file's metadata tied to its own chapters.
    const mixed = chosen.some(item => item.shelfId !== chosen[0].shelfId);
    const collectionTitle = "Vitrine collection";
    const seriesSlug = mixed ? "vitrine-collection" : safeSegment((chosen[0]?.seriesName || "vitrine")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "vitrine");
    const spreads = spreadLookup(volume?.chapters ?? []);
    const rotations = new Map(volume?.chapters.flatMap(ch => [...(ch.rotations ?? [])]));
    const crops = new Map(volume?.chapters.flatMap(ch => [...(ch.crops ?? [])]));
    const count = chosen.reduce((n,ch) => n + ch.pieces.length, 0) - spreads.ends.size;
    if (!count) {
      toast.message("Selected chapters have no stored pages.");
      return;
    }
    const total = count + Number(!!volume?.matter?.front.trim()) + Number(!!volume?.matter?.back.trim());
    const controller = new AbortController();
    const {signal} = controller;
    function cancel() {
      controller.abort();
      setPdfProgress(current=>current && {...current,cancel:undefined,stopping:true});
    }
    setPdfProgress({done:0,total,cancel});
    let completed = 0;
    let updated = performance.now();
    function prepared() {
      signal.throwIfAborted();
      completed++;
      const now = performance.now();
      if (completed === total || now - updated >= 200) {
        updated = now;
        setPdfProgress({done:completed,total,cancel});
      }
    }
    // A long render or an unresolved-import confirmation can outlast
    // transient activation. Ask for a fresh gesture before opening a picker.
    function waitForDestination(fileName: string, done: number) {
      return new Promise<void>((resolve, reject) => {
        setPdfProgress({
          done,
          total,
          ready: { fileName, choose: resolve },
          cancel: () => reject(new DOMException("Save cancelled", "AbortError")),
        });
      });
    }
    async function* textPage(text?: string) {
      if (!text?.trim()) return;
      signal.throwIfAborted();
      const blob = await createMatterPage(text.trim());
      signal.throwIfAborted();
      yield { mime:blob.type, bytes:new Uint8Array(await blob.arrayBuffer()) };
      prepared();
    }
    async function* loadPages(chapters: typeof chosen, matter?: Matter) {
      yield* textPage(matter?.front);
      for (const item of chapters) {
        for (const piece of item.pieces) {
          signal.throwIfAborted();
          if (spreads.ends.has(piece.id)) continue;
          const original = pieceBlob(piece.id);
          if (!original) throw new ExportIssue("Stored image missing. Repair this chapter before exporting.");
          const angle = rotations.get(piece.id);
          const crop = crops.get(piece.id);
          const spread = spreads.starts.get(piece.id);
          const blob = spread ? (await renderSpread(item, spread, pieceBlob)).blob :
            angle || crop ? (await editedStill(original, angle, crop)).blob : original;
          signal.throwIfAborted();
          yield {
            chapter: piece !== item.pieces[0] ? undefined
              : mixed ? item.seriesName + " — " + item.label : item.label,
            bytes: new Uint8Array(await blob.arrayBuffer()),
            mime: blob.type || piece.mime || "image/jpeg",
          };
          prepared();
        }
      }
      yield* textPage(matter?.back);
    }

    try {
      if (mode === "combined") {
        const pages = loadPages(chosen,volume?.matter);
        const title = mixed ? collectionTitle : chosen[0].seriesName;
        const pdf = await chapterPdf(pages, undefined, {...options, signal, print: volume?.print, title});
        const firstNum = chosen[0]?.number;
        const lastNum = chosen.at(-1)?.number;
        const fileName = volume ? safeSegment(volume.title) + ".pdf" :
          mixed ? seriesSlug + ".pdf" :
          firstNum !== null && firstNum !== undefined && lastNum !== null && lastNum !== undefined
            ? `${seriesSlug}-ch-${firstNum}-${lastNum}.pdf`
            : `${seriesSlug}-chapters.pdf`;
        signal.throwIfAborted();
        if (supportsFilePicker && navigator.userActivation?.isActive === false) {
          await waitForDestination(fileName, total);
        }
        setPdfProgress({done:total,total});
        const outcome = await savePdfBlob(pdf, fileName);
        recordExport({title:volume?.title ?? fileName, format:"PDF", count:total, outcome});
        toast.success(outcome === "written"
          ? `Saved ${total} PDF pages to the chosen file.`
          : `Requested download of ${fileName} (${total} pages).`);
      } else {
        const chunkSize = mode === "per-chapter" ? 1 : 10;
        const chapters = chosen.filter(item => item.pieces.length);
        // Both formats consume the same sequence. Opening a ZIP64 file
        // precedes the first render, so cancellation leaves later PDFs untouched.
        async function* parts(): AsyncGenerator<NamedFile> {
          for (let i = 0; i < chapters.length; i += chunkSize) {
            signal.throwIfAborted();
            const slice = chapters.slice(i, i + chunkSize);
            const pages = loadPages(slice);
            const mixedPart = slice.some(item => item.shelfId !== slice[0].shelfId);
            const title = mixedPart ? collectionTitle : slice[0].seriesName;
            const pdf = await chapterPdf(pages, undefined, {...options, signal, title});
            const prefix = mixed ? title : seriesSlug;
            const first = slice[0]?.number;
            const last = slice.at(-1)?.number;
            const single = slice.length === 1 && first != null;
            const ending = single
              ? (mixed ? "-" : "") + safeSegment(chapterFolder(first, slice[0].label))
              : !mixedPart && first != null && last != null
                ? `-ch-${first}-${last}`
                : `-part-${Math.floor(i / chunkSize) + 1}`;
            yield { name: pdfPartName(i + 1, single && !mixed ? "" : prefix, ending, chapters.length), blob: pdf };
          }
        }
        const files = { length: Math.ceil(chapters.length / chunkSize), produce: parts };
        const zipName = `${seriesSlug}-pdfs.zip`;
        if (stream) {
          const picker = window as unknown as {
            showSaveFilePicker(options: { suggestedName: string }): Promise<FileSystemFileHandle>;
          };
          if (navigator.userActivation?.isActive === false) {
            await waitForDestination(zipName, 0);
            setPdfProgress({done:0,total,cancel});
          }
          const handle = await picker.showSaveFilePicker({ suggestedName: zipName });
          try {
            await streamZip64(files, () => handle.createWritable(), signal, (written, count) => {
              // Closing the writable commits the file and cannot be interrupted.
              if (written === count) setPdfProgress({done:total,total});
            });
          } catch (error) {
            if (error instanceof DOMException && error.name === "QuotaExceededError")
              throw new ExportIssue("Not enough space to save ZIP64. Check the destination, free space or export fewer chapters to a new file.");
            if (!signal.aborted && error instanceof DOMException && error.name === "AbortError")
              throw new ExportIssue("ZIP64 write interrupted. Check the destination before retrying.");
            throw error;
          }
          recordExport({ title: zipName, format: "ZIP64", count: files.length, outcome: "written" });
          toast.success(`Saved ${files.length} PDF${files.length === 1 ? "" : "s"} to a ZIP64 archive.`);
        } else {
          const zipBlob = await zipStored(files, signal);
          signal.throwIfAborted();
          triggerBlobDownload(zipBlob, zipName);
          recordExport({ title: zipName, format: "PDF ZIP", count: files.length, outcome: "requested" });
          toast.success(`Requested download of ${files.length} PDF${files.length === 1 ? "" : "s"} in ${zipName}.`);
        }
      }
      setPdfDialogOpen(false);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      const message = exportMessage(error, stream
        ? "Could not write ZIP64. Check the destination and free space, then retry."
        : mode === "combined"
          ? "Could not create that PDF. Review the original pages and retry."
          : "Could not prepare the PDF ZIP. Review the original pages or export fewer chapters.");
      if (volume) return message;
      setPdfError(message);
    } finally {
      setPdfProgress(undefined);
    }
  }

  async function checkSeriesUpdates(series: Series, mode: "new" | "missing") {
    if (busy.current || checkingSeries) return;
    const latest = [...series.chapters]
      .filter((ch) => /^https?:/i.test(ch.sourcePage))
      .sort((a, b) => (b.number ?? 0) - (a.number ?? 0))[0];
    if (!latest) {
      toast.message("No source URL saved for this series.");
      return;
    }
    setCheckingSeries(`${series.shelfId}:${mode}`);
    try {
      const page = await gatherPage({ data: { url: latest.sourcePage } });
      const menu = chapterQueue(page.pageUrl, page.follow);
      if (!menu.length) {
        toast.message("Could not verify updates. No other releases were identified on this page.");
        return;
      }
      if (mode === "new") {
        const newer = newReleases(menu, series.chapters);
        if (newer.length === 0) {
          toast.message("No newer releases found among the chapters listed on this page.");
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
        if (!top || !bottom) throw Error("Pages changed. Reopen this chapter.");
        const topBlob = pieceBlob(top.id);
        const bottomBlob = pieceBlob(bottom.id);
        if (!topBlob || !bottomBlob) throw Error("An original is unavailable. Repair this chapter.");
        const stitched = await stitchPairBlob(topBlob, bottomBlob);
        const first = await captureOriginal(top, topBlob);
        const second = await captureOriginal(bottom, bottomBlob);
        undoRows.push(first, second);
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
          originals: [{ ...first.piece, blob: first.blob }, { ...second.piece, blob: second.blob }],
          sourceDigest: await pageDigest(stitched.blob),
          blob: stitched.blob,
          order: top.order,
        });
      }
      if (inputs.length === 0) return;
      const created = await addPiecesBatch(inputs, removeIds);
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
    // Find all visually matching edge pages across every chapter in this series.
    const series = fullLibrary.find((s) => s.shelfId === shelfId);
    const matchIds = new Set<string>(ids);
    if (series) {
      for (const ch of series.chapters) {
        const chPieces = ch.pieces
          .map((row) => pieceById.get(row.id))
          .filter((row): row is Piece => Boolean(row));
        const edgeIdx = new Set<number>();
        if (chPieces.length > 0) edgeIdx.add(0);
        if (chPieces.length > 1) edgeIdx.add(chPieces.length - 1);
        for (let k = 2; k <= Math.min(4, chPieces.length); k++) edgeIdx.add(chPieces.length - k);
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
    if (!window.confirm("Hold " + matchIds.size + " matching pages for review in this series? You can restore them later.")) return;
    try {
      for (const id of matchIds) {
        const piece = pieceById.get(id);
        const blob = pieceBlob(id);
        const ch = series?.chapters.find(c => c.pieces.some(p => p.id === id));
        if (!piece || !blob || !ch) throw Error("Missing original. Kept existing pages.");
        await addQuarantined(ch.key, "Series rule", {...piece,blob});
      }
      await removePieces([...matchIds]);
      const rules = blockedHashesRef.current;
      const merged = {...rules, [shelfId]: [...new Set([...(rules[shelfId] ?? []),...newHashes])]};
      setBlockedHashes(merged);
      writeBlockedHashes(merged);
      setPickedPages(new Set());
      toast.success("Matching pages held for review.");
    } catch (e) { toast.error(errorMessage(e,"Could not hold pages.")); }

  }

  async function deletePiecesByIds(ids: string[], label: string, rememberDismissed = true) {
    if (ids.length === 0) return;
    const undoRows: { piece: Piece; blob: Blob }[] = [];
    const urls: string[] = [];
    try {
      for (const id of ids) {
        const piece = pieceById.get(id);
        const blob = pieceBlob(id);
        if (!piece || !blob) throw Error("Page changed. Reload the cabinet and try again.");
        undoRows.push(await captureOriginal(piece, blob));
        if (piece.imageUrl) urls.push(piece.imageUrl);
      }
      await removePieces(ids);
    } catch (error) {
      toast.error(errorMessage(error, "Could not save originals for Undo. Deletion cancelled."));
      return;
    }
    if (rememberDismissed) markDismissed(urls);
    else unmarkDismissed(urls);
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
    try {
      await restorePieces(entry.rows, entry.removeIds);
    } catch (error) {
      undoStack.current.push(entry);
      setUndoCount(undoStack.current.length);
      toast.error(errorMessage(error, "Restore failed. Undo remains available."));
      return;
    }
    unmarkDismissed(entry.rows.map((row) => row.piece.imageUrl));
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

  function openChapterReader(chapter: Chapter, fromSearch = true, list?: string[]) {
    const firstUnread = (fromSearch && query.trim() ? chapter.pieces.find(p => filteredPieces.some(m => m.id === p.id)) : undefined) ?? chapter.pieces.find(p => p.id === visibleId(progress.page[chapter.key])) ?? chapter.pieces.find((piece) => !seen.has(piece.id)) ?? chapter.pieces[0];
    if (!firstUnread) return;
    navigation.remember(list ? "read-later" : "chapter-" + chapter.pieces[0].id);
    setReadingChapterKey(chapter.key, list);
    setCursorPieceId(firstUnread.id);
  }

  function stepReaderChapter(delta: number) {
    if (!readingChapter) return;
    if (reading?.list) {
      const from = reading.list.indexOf(readingChapter.key);
      const target = reading.list[from + delta];
      if (!target) return void toast.message(delta > 0 ? "End of Read later" : "Start of Read later");
      const chapter = readingOrder.find((ch) => ch.key === target);
      if (!chapter) return void toast.message("Chapter unavailable. Reopen Read later to check the list.");
      return openChapterReader(chapter, false, reading.list);
    }
    const siblings = readingOrder.filter(c => c.shelfId === readingChapter.shelfId);
    const index = siblings.findIndex((item) => item.key === readingChapter.key);
    const next = siblings[index + delta];
    if (!next) {
      toast.message(delta > 0 ? "End of this series" : "First chapter of this series");
      return;
    }
    openChapterReader(next, false);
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
    if (keysOpen && command.id !== "close" && command.id !== "help") return false;
    if (command.id === "close") {
      if (isEditableTarget(target) && target instanceof HTMLElement) target.blur();
      else if (keysOpen) setKeysOpen(false);
      else if (openPieceId) setOpenPieceId(null);
      else if (handoff) setHandoff(null);
      else if (readingChapterKey) setReadingChapterKey(null);
      else if (pickedPages.size > 0) setPickedPages(new Set());
      else if (query) {
        setSelectedChapters(new Set());
        setPickedPages(new Set());
        setExpandedChapter(null);
        setQuery("");
      } else return false;
      return true;
    }
    if (command.id === "help") {
      setKeysOpen((open) => !open);
      return true;
    }
    if (command.id === "search" || command.id === "find" || command.id === "address") {
      const field = document.getElementById(command.id === "address" ? "page-url" : "search");
      if (!field) return false;
      field.focus();
      return true;
    }
    if (command.id === "gather") {
      void runImport();
      return true;
    }
    if (command.id === "undo" && undoStack.current.length > 0) {
      void undoDelete();
      return true;
    }
    if (command.id === "remove" && expandedChapter && pickedPages.size > 0) {
      const ids = [...pickedPages];
      void deletePiecesByIds(ids, `${ids.length} page${ids.length === 1 ? "" : "s"}`);
      return true;
    }
    if (command.id === "nextChapter" && readingChapter) {
      stepReaderChapter(1);
      return true;
    }
    if (command.id === "prevChapter" && readingChapter) {
      stepReaderChapter(-1);
      return true;
    }
    if ((command.id === "next" || command.id === "down") && readingChapter) {
      const idx = readingPieces.findIndex((p) => p.id === cursorPieceId);
      const next = readingPieces[idx + 1];
      if (next) setCursorPieceId(next.id);
      else stepReaderChapter(1);
      return true;
    }
    if ((command.id === "prev" || command.id === "up") && readingChapter) {
      const idx = readingPieces.findIndex((p) => p.id === cursorPieceId);
      const prev = readingPieces[idx - 1];
      if (prev) setCursorPieceId(prev.id);
      return true;
    }
    return false;
  };

  const continuePiece = useMemo(() => {
    for (const id of visibleHistory) {
      const piece = pieceById.get(id);
      if (piece) return piece;
    }
    for (const chapter of allChapters) {
      const unread = chapter.pieces.find((piece) => !seen.has(piece.id));
      if (unread) return pieceById.get(unread.id) ?? null;
    }
    return null;
  }, [allChapters, pieceById, visibleHistory, seen]);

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

  const showImportPanel = showImports || folderBusy || importing || cabinet.pieces.length === 0;
  const browsing = !query.trim() && !edgeReviewShelfId;
  const detail = browsing ? seriesList.find((item) => item.shelfId === activeShelf) : undefined;
  const exportPieces = detail ? selectedPiecesForExport.filter((piece) => piece.shelfId === detail.shelfId) : selectedPiecesForExport;
  const showGallery = browsing && gallery && !detail;
  const spotlight = continuePiece && allChapters.find((entry) =>
    entry.pieces.some((piece) => piece.id === continuePiece.id)
  );
  const featuredSeries = seriesList.find((item) => item.shelfId === spotlight?.shelfId);
  function changeView(grid: boolean, shelf: string | null = null) {
    setGallery(grid);
    setActiveShelf(shelf);
    setEdgeReviewShelfId(null);
    setExpandedChapter(null);
    setPickedPages(new Set());
    setQuery("");
    setSelectedChapters(new Set());
  }

  // Retry and Stop can remove their own buttons. Keep the result available
  // and move keyboard focus only if the user has not moved elsewhere.
  const importFeedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!importing && importFeedback.current === document.activeElement)
      importFeedback.current?.scrollIntoView({ block: "start" });
  }, [importing]);

  function revealImportStatus(trigger: HTMLButtonElement) {
    setShowImports(true);
    if (trigger !== document.activeElement) return;
    requestAnimationFrame(() => {
      if (document.activeElement === trigger || document.activeElement === document.body)
        importFeedback.current?.focus();
    });
  }

  function onSubmitImport(event: FormEvent) {
    event.preventDefault();
    if (!folderBusy) void runImport(url);
  }

  return (
    <div
      className="flex min-h-dvh flex-col bg-bg text-fg"
      onDragEnter={(event) => {
        event.preventDefault();
        if (document.querySelector('[role="dialog"]')) return;
        dragDepth.current += 1;
        setDragOver(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = document.querySelector('[role="dialog"]') ? "none" : "copy";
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
        if (folderBusy || document.querySelector('[role="dialog"]')) return;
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
      <header className="vt-masthead" hidden={!!readingChapter}>
        <div className="vt-mast-inner">
          <h1>
            <button type="button" className="vt-name" aria-label="Vitrine library" onClick={() => changeView(true)}>
              Vitrine <LibraryBig aria-hidden="true" />
            </button>
          </h1>
          {cabinet.pieces.length > 0 && (
            <p className="hidden text-sm text-muted tabular-nums lg:block">
              {cabinet.pieces.length} pages · {formatBytes(totalBytes)}
            </p>
          )}
          <div className="vt-tools">
            {undoCount > 0 && (
              <button type="button" aria-label="Undo" title="Undo" onClick={() => void undoDelete()}>
                <RotateCcw size={18} />
              </button>
            )}
            <BackupPanel held={quarantined} disabled={folderBusy || importing || stitching} onRepair={(target: string) => {
              if (busy.current || !/^https?:\/\//i.test(target)) return;
              setShowImports(true);
              void runImport(target, [target], true);
            }} />
            <button type="button" aria-label="Keys" title="Keyboard shortcuts" onClick={() => setKeysOpen(true)}>
              <Keyboard size={19}/>
            </button>
            <AppearancePicker />
            {cabinet.pieces.length > 0 && !importing && !folderBusy && (
              <button type="button" className="vt-add" aria-expanded={showImports} aria-controls="vt-import"
                onClick={() => { setShowImports(!showImports); setConfirmClearAll(false); }}>
                {showImports ? <X size={16}/> : <Plus size={16}/>} {showImports ? "Close" : "Add titles"}
              </button>
            )}
          </div>
        </div>
      </header>
      <main className={readingChapter ? "flex w-full flex-1 flex-col" : "vt-main"}>
        {!readingChapter ? (
          <section id="vt-import" hidden={!showImportPanel} className="flex flex-col gap-3 border border-line bg-surface p-4">
            {cabinet.pieces.length === 0 && <h2 className="vt-heading">Start your collection</h2>}
            <form onSubmit={onSubmitImport} className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
              <label className="sr-only" htmlFor="page-url">
                Chapter or gallery address
              </label>
              <input
                id="page-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="Paste chapter address (e.g. https://site.com/comic/series-chapter-10/)"
                inputMode="url"
                className="h-11 min-w-0 sm:flex-1 rounded-md border border-muted bg-raised px-3 text-base text-fg placeholder:text-muted"
              />
              <div className="vt-range flex items-center gap-1.5" onFocusCapture={revealDialogFocus}>
                <label className="sr-only" htmlFor="from-chapter">
                  From chapter
                </label>
                <input
                  id="from-chapter"
                  type="text"
                  title="Release number or name, such as 12.10, 12B or Extra 2"
                  value={fromChapter}
                  onChange={(event) => setFromChapter(event.target.value)}
                  placeholder="From"
                  className="h-11 w-20 rounded-md border border-muted bg-raised px-2 text-sm text-fg placeholder:text-muted"
                />
                <span className="text-muted">–</span>
                <label className="sr-only" htmlFor="to-chapter">
                  To chapter
                </label>
                <input
                  id="to-chapter"
                  type="text"
                  title="Release number or name, such as 12.10, 12B or Extra 2"
                  value={toChapter}
                  onChange={(event) => setToChapter(event.target.value)}
                  placeholder="To"
                  className="h-11 w-20 rounded-md border border-muted bg-raised px-2 text-sm text-fg placeholder:text-muted"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={folderBusy} className="min-w-[min(7rem,100%)]">
                  {importing ? <Loader2 className="size-4 motion-safe:animate-spin" /> : null}
                  {importing || remoteActive ? "Queue" : "Import"}
                </Button>
                {importing ? (
                  <Button
                    type="button"
                    tone="quiet"
                    onClick={event => {
                      revealImportStatus(event.currentTarget);
                      stopImport.current = true;
                      importAbortRef.current?.abort();
                      setImportStatus("Stopping…");
                    }}
                  >
                    Stop
                  </Button>
                ) : null}
                <Button type="button" disabled={folderBusy || importing} tone="quiet" onClick={() => fileRef.current?.click()}>
                  <ImagePlus className="size-4" />
                  Files
                </Button>
                {!importing && !folderBusy && (cabinet.pieces.length > 0 || failedChapters.length > 0 || Object.values(quarantined).some(rows => rows.length)) ? (
                  confirmClearAll ? (
                    <>
                      <Button
                        type="button"
                        tone="danger"
                        onClick={() => {
                          stopImport.current = true;
                          importAbortRef.current?.abort();
                          setConfirmClearAll(false);
                          dismissedRef.current.clear();
                          undoStack.current = [];
                          setUndoCount(0);
                          setSelectedChapters(new Set());
                          setExpandedChapter(null);
                          setEdgeReviewShelfId(null);
                          setPickedPages(new Set());
                          setFailedChapters([]);
                          setImportStatus("");
                          setImportDetail("");
                          void clearWithQueue(() => clearAllPieces().then(clearAllQuarantined)).then(() => toast.success("Cleared cabinet.")).catch(error => toast.error(errorMessage(error, "Could not finish clearing the cabinet.")));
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
                hidden
                aria-label="Import local files"
                type="file"
                accept=".cbz,.zip,.pdf,image/jpeg,image/png,image/gif,image/webp,image/avif,image/bmp"
                multiple
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (files.length > 0) void importFiles(files);
                }}
              />
            </form>
            <div className="flex flex-wrap items-start gap-2">
              <FolderImport disabled={importing || stitching} onBusyChange={setFolderBusy} />
              <ReleasePreview key={JSON.stringify([url,fromChapter,toChapter,importing])}
                disabled={importing || folderBusy || stitching || !url.trim()}
                discover={async () => {
                  const from = parseRelease(fromChapter);
                  const to = parseRelease(toChapter);
                  const first = await gatherPage({data:{url:url.trim()}});
                  const history = new Map((await readImportArchive()).jobs.map(j=>[canonicalPage(j.url),j.state]));
                  return [...new Set(resolveImportQueue(first,from,to))].map(address=>({
                    url:address, history:history.get(canonicalPage(address)),
                  }));
                }}
                onImport={selected => void runImport(selected[0],selected,false,{
                  url:selected[0], from:"", to:"", selected,
                })} />
            </div>

            <div className="flex flex-col gap-1 text-sm text-muted">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p ref={importFeedback} tabIndex={-1} aria-live="polite" aria-atomic="true" aria-busy={importing}>
                  {importStatus
                    ? `${importStatus}${importDetail ? ` — ${importDetail}` : ""}`
                    : "Imports from this chapter through the end of the series, skipping credits and saved chapters."}
                  {remoteActive && !importing ? " Another tab is importing." : ""}
                  {queueCount > 0 ? ` (${queueCount} queued)` : ""}
                </p>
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

        {!readingChapter && announceEmpty && !waiting.length && (
          <p role="status" className="scroll-my-1" tabIndex={-1} ref={emptyNotice} onBlur={() => setAnnounceEmpty(false)}>
            No waiting imports.
          </p>
        )}
        {!readingChapter && waiting.length > 0 && (
          <section ref={queueRegion} onFocusCapture={revealDialogFocus} aria-label="Waiting imports" className="rounded-md border border-line bg-raised p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">Waiting imports ({waiting.length})</h2>
              {!importing && !folderBusy && !remoteActive && <Button onClick={() => void processWaiting()}>Resume queue</Button>}
            </div>
            {waitingRows.map(({job,key},i)=>(
              <div key={key}
                role="group" tabIndex={-1} data-waiting-row={i}
                aria-labelledby={`waiting-item-${i} waiting-range-${i}`}
                className="flex flex-wrap items-center gap-2 py-1 scroll-my-1 [&_button]:scroll-my-1 wrap-anywhere focus:outline-2 focus:outline-brass">
                <span id={`waiting-item-${i}`} title={job.url} className="min-w-[min(3rem,100%)] flex-1 truncate">
                  <span className="sr-only">Item {i+1} of {waiting.length}, </span>{job.url}
                </span>
                <span id={`waiting-range-${i}`}>{job.selected ? job.selected.length + " selected releases" : (job.from || "Start") + " to " + (job.to || "end")}</span>
                {i>0 && <Button tone="quiet" aria-describedby={`waiting-range-${i}`} aria-label={"Move first, item " + (i+1) + ", " + job.url} onClick={()=>void changeWaiting(job,"first",key).catch(queueError)}>Move first</Button>}
                <Button tone="quiet" aria-describedby={`waiting-range-${i}`} aria-label={"Remove item " + (i+1) + ", " + job.url} onClick={()=>void changeWaiting(job,"remove",key).catch(queueError)}>Remove</Button>
              </div>
            ))}
          </section>
        )}
        {!readingChapter && !importing && !folderBusy && failedChapters.length > 0 ? (
          <section aria-label="Incomplete imports" className="rounded-md border border-line bg-raised p-4">
            <h2 className="font-semibold">Incomplete imports ({failedChapters.length})</h2>
            {[...new Set(failedChapters.map(job => job.shelfId))].map(id => {
              const queue = failedChapters.filter(job => job.shelfId === id).map(job => job.url);
              return queue.length > 1 ? (
                <Button key={id} tone="quiet" onClick={event => {
                  revealImportStatus(event.currentTarget);
                  void runImport(queue[0], queue);
                }}>
                  Resume {shelfNames.get(id)} ({queue.length})
                </Button>
              ) : null;
            })}
            <ul className="max-h-64 overflow-auto text-sm">
              {failedChapters.map((job, index) => (
                <li key={job.url} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span id={"failed-job-" + index} className="min-w-0 flex-1 break-words" title={job.url}>
                    {shelfNames.get(job.shelfId)} / {job.label} · {job.reason}
                  </span>
                  <Button tone="quiet" aria-describedby={"failed-job-" + index} onClick={event => {
                    revealImportStatus(event.currentTarget);
                    void runImport(job.url, [job.url]);
                  }}>Retry</Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {!readingChapter && !importing && !folderBusy && Object.values(quarantined).some(rows => rows.length) ? (
          <details className="rounded-md border border-line p-3">
            <summary className="cursor-pointer">Held for review ({Object.values(quarantined).flat().length})</summary>
            <div className="mt-2 grid max-h-96 grid-cols-2 gap-2 overflow-auto sm:grid-cols-4 md:grid-cols-6">
              {Object.values(quarantined).flat().map((entry, index) => (
                <div key={entry.id} className="flex flex-col gap-1 text-xs">
                  <img loading="lazy" src={entry.previewUrl} alt={entry.input.title} className="aspect-[3/4] w-full object-contain" />
                  <span id={"held-page-" + index}>{shelfNames.get(entry.input.shelfId)} · {entry.input.title}</span>
                  <span id={"held-reason-" + index}>{entry.reason}</span>
                  <Button tone="quiet" aria-describedby={"held-page-" + index + " held-reason-" + index}
                    onClick={() => void restoreQuarantined(entry)}>Restore</Button>
                </div>
              ))}
            </div>
          </details>
        ) : null}
        {readingChapter && readingPieces.length > 0 ? (
          <ReadView
            listPosition={reading?.list ? (reading.list.indexOf(reading.key) + 1) + " of " + reading.list.length : undefined}
            bookmarkIds={progress.bookmarks}
            onNoteJump={(id) => {
              const ch = readingOrder.find(c => c.pieces.some(p => p.id === id));
              if (ch) { setReadingChapterKey(ch.key); setCursorPieceId(id); }
            }}
            key={readingChapter.shelfId}
            seriesName={shelfNames.get(readingChapter.shelfId)}
            chapterLabel={readingChapter.label}
            onSeen={(id) => {
              const current = progressRef.current;
              if (current.seen.includes(id)) return;
              const next = { ...current, seen: [...current.seen, id] };
              remember(next);
            }}
            pieces={readingPieces}
            cursorId={cursorPieceId}
            rtl={progress.rtl}
            fit={progress.fit}
            onCursor={setCursorPieceId}
            onOpen={setOpenPieceId}
            onBack={() => setReadingChapterKey(null)}
            onPrevChapter={() => stepReaderChapter(-1)}
            onNextChapter={() => stepReaderChapter(1)}
            onFit={(fit) => remember({ ...progress, fit })}
            onDirection={() => remember({ ...progress, rtl: !progress.rtl })}
            onBookmark={(ids, active) => {
              const current = progressRef.current;
              const bookmarks = new Set(current.bookmarks);
              for (const id of ids) {
                if (active) bookmarks.add(id);
                else bookmarks.delete(id);
              }
              remember({ ...current, bookmarks: [...bookmarks] });
            }}
          />
        ) : cabinet.pieces.length === 0 && !importing ? (
          <section className="rounded-lg border border-dashed border-line bg-surface/60 px-6 py-12 text-center">
            <p className="text-base font-medium">Your cabinet is empty</p>
            <p className="mt-1 text-sm text-muted">
              Paste a manga chapter URL above and click Import, or drop CBZ, ZIP or image files anywhere on this page.
            </p>
          </section>
        ) : (
          <section className="flex min-w-0 flex-col gap-5">
            {showGallery && spotlight && continuePiece && (
              <ReadingSpotlight chapter={spotlight} pageId={continuePiece.id}
                isResume={visibleHistory.includes(continuePiece.id)}
                coverId={pieceById.get(covers[spotlight.shelfId])?.shelfId === spotlight.shelfId
                  ? covers[spotlight.shelfId] : featuredSeries?.coverId}
                onRead={() => {
                  navigation.remember("spotlight");
                  setReadingChapterKey(spotlight.key);
                  setCursorPieceId(continuePiece.id);
                }}/>
            )}
            <div className="vt-bar" id="vt-library">
              {detail ? (
                <button type="button" className="flex items-center gap-2 py-2" onClick={() => changeView(true)}>
                  <ArrowLeft size={18}/> All series
                </button>
              ) : <h2 className="vt-heading">{query.trim() ? "Search results" : "My library"}</h2>}
              {showGallery && seriesList.length > 1 && (
                <select className="vt-sort" aria-label="Sort library" value={shelfOrder} onChange={(event) => setShelfOrder(event.target.value as ShelfOrder)}>
                  <option value="recent">Recently read</option>
                  <option value="title">Title</option>
                  <option value="added">Recently added</option>
                  <option value="unread">Unread pages</option>
                </select>
              )}
              {fullLibrary.length > 0 && <ReadLater series={fullLibrary} selected={selectedChapters}
                visibleId={visibleId} onRead={(chapter, list) => openChapterReader(chapter, false, list)} />}
              {fullLibrary.length > 0 && <Studio series={fullLibrary} busy={makingPdf || importing || folderBusy}
                onPdf={(chapters,title,print,matter) => exportChaptersPdf(new Set(), "combined", "original", {chapters,title,print,matter})}
                onSave={(chapters,title,includeAddresses,matter) => openSave(chapters.flatMap(ch=>ch.pieces.map(p=>pieceById.get(p.id)!)),title,chapters,includeAddresses,matter)}
              />}
              <div className="vt-modes">
                <button type="button" aria-label="Gallery view" title="Gallery view" aria-pressed={showGallery} onClick={() => changeView(true)}><LayoutGrid size={19}/></button>
                <button type="button" aria-label="List view" title="List view" aria-pressed={!showGallery && !detail} onClick={() => changeView(false)}><List size={21}/></button>
              </div>
            </div>
            <div className="vt-actions">
                {!showGallery && !edgeReviewShelfId && allChapters.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {!detail && (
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
                  )}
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
                    disabled={exportPieces.length === 0}
                    onClick={() =>
                      void openSave(
                        exportPieces,
                        selectedChapters.size > 0
                          ? `${selectedChapters.size} chapters`
                          : detail?.name || (seriesList.length === 1 ? seriesList[0]?.name : "Vitrine") || "Vitrine",
                      )
                    }
                  >
                    <FolderOutput className="size-4" />
                    {selectedChapters.size > 0 ? `Save (${selectedChapters.size})` : detail ? "Save series" : "Save all"}
                  </Button>
                </div>
                )}
                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
                  <label className="sr-only" htmlFor="search">
                    Filter chapters
                  </label>
                  <input
                    id="search"
                    value={query}
                    onChange={(event) => { setQuery(event.target.value); setSelectedChapters(new Set()); setPickedPages(new Set()); setExpandedChapter(null); setEdgeReviewShelfId(null); }}
                    placeholder="Series, chapter, author or arc"
                    className="h-11 w-full rounded-md border border-muted bg-surface pr-9 pl-9 text-sm text-fg placeholder:text-muted"
                  />
                  {query ? (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => {
                        setQuery("");
                        setSelectedChapters(new Set());
                        setPickedPages(new Set());
                        setExpandedChapter(null);
                        document.getElementById("search")?.focus();
                      }}
                      className="absolute top-1/2 right-2 flex size-7 -translate-y-1/2 items-center justify-center text-muted hover:text-fg"
                    >
                      <X className="size-4" />
                    </button>
                  ) : null}
                </div>
              </div>
            {query.trim() && seriesList.length === 0 && unsortedPieces.length === 0 && (
              <p role="status" className="py-6 text-muted">No titles or pages match this search.</p>
            )}

            {edgeReviewShelfId && seriesList.some((s) => s.shelfId === edgeReviewShelfId) ? (
              <EdgeReviewView
                series={seriesList.find((s) => s.shelfId === edgeReviewShelfId)!}
                pieceById={pieceById}
                blockedCount={blockedHashes[edgeReviewShelfId]?.length ?? 0}
                onBack={() => setEdgeReviewShelfId(null)}
                onDelete={(ids, label) => void deletePiecesByIds(ids, label)}
                onBlockAcrossSeries={(ids, shelfId) => void blockAcrossSeries(ids, shelfId)}
                onClearBlocked={() => {
                  const next = {...blockedHashes, [edgeReviewShelfId]: []};
                  setBlockedHashes(next);
                  writeBlockedHashes(next);
                  toast.success("Cleared blocked credit hashes.");
                }}
                onInspect={(id) => setOpenPieceId(id)}
              />
            ) : (
              showGallery ? <CoverGallery {...navigation.choices} series={seriesList} records={metadata.records} history={visibleHistory} bookmarks={progress.bookmarks.map(visibleId)}
                order={shelfOrder} covers={covers}
                onRead={(key,id) => { navigation.remember("visit-" + id); setReadingChapterKey(key); setCursorPieceId(id); }}
                onOpen={(id) => changeView(true, id)}/> :
              (detail ? [detail] : seriesList).map((series) => {
                const allSeriesSelected = series.chapters.every((item) => selectedChapters.has(item.key));
                const totalSeriesPages = series.chapters.reduce((sum, item) => sum + item.pieces.length, 0);
                return (
                  <div key={series.shelfId} className="vt-series border-y border-line">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
                      <div>
                        <h2 className="vt-heading" data-library-anchor="series" tabIndex={-1}>{series.name}</h2>
                        <p className="text-sm text-muted tabular-nums">
                          {series.chapters.length} chapter{series.chapters.length === 1 ? "" : "s"} · {totalSeriesPages}{" "}
                          pages
                          {series.unread > 0 ? ` · ${series.unread} unread` : " · Read"}
                          {series.gaps.length > 0 ? ` · missing ${series.gaps.join(", ")}` : ""}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {series.chapters.some(ch => /^https?:/i.test(ch.sourcePage)) ? <>
                        <Button
                          tone="quiet"
                          disabled={folderBusy || importing || checkingSeries !== null}
                          onClick={() => void checkSeriesUpdates(series, "new")}
                        >
                          <RefreshCw className={`size-4 ${checkingSeries === `${series.shelfId}:new` ? "motion-safe:animate-spin" : ""}`} />
                          Check new
                        </Button>
                        {series.gaps.length > 0 ? (
                          <Button
                            tone="quiet"
                            disabled={folderBusy || importing || checkingSeries !== null}
                            onClick={() => void checkSeriesUpdates(series, "missing")}
                          >
                            Fill {series.gaps.length} missing
                          </Button>
                        ) : null}
                        </> : <span className="text-sm text-muted">Local book</span>}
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

                  <SeriesDetails series={fullLibrary.find(s => s.shelfId === series.shelfId) ?? series}
                    metadata={metadata} visibleId={visibleId} onEdition={id => changeView(true, id)} onRead={ch => openChapterReader(ch, false)} />
                  <ul className="divide-y divide-line">
                    {series.chapters.map((item) => {
                      const checked = selectedChapters.has(item.key);
                      const isExpanded = expandedChapter === item.key;
                      const label = item.label;
                      const activeEntry = activeChapters[item.key];
                      const chosenInChapter = isExpanded
                        ? expandedPieces.filter((piece) => pickedPages.has(piece.id))
                        : [];

                      return (
                        <li key={item.key}>
                          <div className="vt-chapter" data-open={isExpanded}>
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
                                {item.pieces.length} {item.pieces.length === 1 ? "page" : "pages"}{item.unread > 0 ? ` · ${item.unread} left` : ""}
                              </span>
                            </button>

                            <Button tone="quiet" className="px-3" data-library-anchor={"chapter-" + item.pieces[0].id} onClick={() => openChapterReader(item)}>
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
                                  <Button tone="quiet" disabled={chosenInChapter.length !== 1} onClick={() => chooseCover(series.shelfId, chosenInChapter[0]?.id)}>
                                    Set cover
                                  </Button>
                                  {covers[series.shelfId] && <Button tone="quiet" onClick={() => chooseCover(series.shelfId)}>Reset cover</Button>}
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
                                  {expandedPieces.some(p => p.originals?.length) && (
                                    <Button tone="quiet" disabled={stitching || importing} onClick={async () => {
                                      const joined = expandedPieces.filter(p => p.originals?.length);
                                      const originals = joined.flatMap(p => p.originals ?? []);
                                      if (originals.some(p => pieceById.has(p.id))) {
                                        toast.error("An original was already restored. Check this chapter.");
                                        return;
                                      }
                                      try {
                                        const rows = [];
                                        for (const { blob, ...piece } of originals) {
                                          rows.push(await captureOriginal(piece, blob));
                                        }
                                        await restorePieces(rows, joined.map(p => p.id));
                                      } catch (error) {
                                        toast.error(errorMessage(error, "Restore failed. Reload the chapter and try again."));
                                        return;
                                      }
                                      undoStack.current = undoStack.current.filter(e => !e.removeIds?.some(id => joined.some(p => p.id === id)));
                                      setUndoCount(undoStack.current.length);
                                      setPickedPages(new Set());
                                      toast.success("Original pages restored.");
                                    }}>Restore split originals</Button>
                                  )}
                                  {(() => {
                                    const splitPairs = detectSplitPairs(expandedPieces);
                                    if (!splitPairs.length) return null;
                                    return (
                                      <>
                                        <SeamReview pieces={expandedPieces} pairs={splitPairs}
                                          disabled={stitching || importing}
                                          stitch={pair => void stitchChapterSplits(expandedPieces, [pair])} />
                                        <Button
                                          tone="quiet"
                                          disabled={stitching || importing}
                                          onClick={() => void stitchChapterSplits(expandedPieces, splitPairs)}
                                        >
                                          <Scissors className="size-4" />
                                          {stitching ? "Stitching…" : `Stitch ${splitPairs.length} split pages`}
                                        </Button>
                                      </>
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
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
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
            Drop a CBZ, ZIP, images or a chapter link to add to Vitrine
          </p>
        </div>
      ) : null}

      <Dialog.Root open={handoff !== null} onOpenChange={(open) => { if (!open) setHandoff(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/80" />
          <Dialog.Content {...dialogFocus} {...handoffFocus} className="fixed inset-x-4 top-1/2 z-50 mx-auto max-h-[90dvh] overflow-auto max-w-md -translate-y-1/2 rounded-lg border border-line bg-surface p-6 text-fg shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <Dialog.Title className="font-display text-lg font-semibold">Save to folder or ZIP</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" aria-label="Close save dialog" className="grid size-11 shrink-0 place-items-center text-muted hover:text-fg">
                  <X className="size-4" />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="sr-only">Choose a destination for the selected files.</Dialog.Description>
            {handoff ? <SaveDesk label={handoff.label} files={handoff.files} framed={framed} onWritten={() => {
                const current = progressRef.current;
                remember({ ...current, exported: [...new Set([...current.exported, ...handoff.ids])] });
              }} /> : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <PdfExportDialog
        open={pdfDialogOpen}
        canStream={!framed && typeof window !== "undefined" &&
          "showSaveFilePicker" in window && typeof window.showSaveFilePicker === "function"}
        chapterCount={selectedChapters.size}
        pageCount={allChapters
          .filter((item) => selectedChapters.has(item.key))
          .reduce((sum, item) => sum + item.pieces.length, 0)}
        busy={makingPdf}
        progress={pdfProgress}
        error={pdfError}
        onClose={() => {
          setPdfError(undefined);
          setPdfDialogOpen(false);
        }}
        onExport={(mode, quality, stream) => void exportChaptersPdf(selectedChapters, mode, quality, undefined, stream)}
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
