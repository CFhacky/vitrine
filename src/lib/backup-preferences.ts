import { buildLibrary, type LibraryPiece } from "./library.ts";
import { PROGRESS_KEY } from "./progress.ts";
import { uniqueJsonNames } from "./backup-json.ts";
import { EXPORT_HISTORY_KEY, readExports } from "./export-history.ts";
import { validReadingList } from "./read-later.ts";
import { validReaderTrim } from "./reader-trim.ts";
import { NOTEBOOK_KEY, readNotes } from "./notebook.ts";
import { SERIES_METADATA_KEY, decodeSeriesRecords } from "./series-metadata.ts";
import { STUDIO_KEY, readVolumes } from "./studio.ts";
import { WAITING_KEY, readWaiting } from "./waiting-imports.ts";

// A desktop position carries one confirmed page, never a replacement for
// the browser's entire progress record. It is neither stored nor recaptured.
export const TRANSFER_POSITION_KEY = "vitrine-transfer-position-v1";

// Keep capture, restore and startup recovery on the same set of keys.
// Shelf-specific reader settings are collected separately by shelf ID.
export const backupKeys: readonly string[] = [
  EXPORT_HISTORY_KEY, SERIES_METADATA_KEY, WAITING_KEY, STUDIO_KEY, NOTEBOOK_KEY,
  PROGRESS_KEY, "vitrine-covers", "vitrine-theme", "vitrine-blocked-hashes",
];

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  // The archive reviver also creates Blobs. A Blob with no enumerable
  // properties must never pass as a dictionary of optional settings.
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function id(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function placements(value: unknown) {
  return (
    record(value) &&
    Object.entries(value).every(([key, page]) => id(key) && id(page))
  );
}

function readingOptions(value: Record<string, unknown>) {
  return (
    (value.rtl === undefined || typeof value.rtl === "boolean") &&
    (value.fit === undefined ||
      value.fit === "width" ||
      value.fit === "height" ||
      value.fit === "page")
  );
}

// Older progress records predate bookmarks and export history. Missing fields
// take readProgress defaults. Present fields must survive restore without loss.
function progress(value: unknown) {
  if (!record(value) || !readingOptions(value)) return false;
  if (value.readLater !== undefined && !validReadingList(value.readLater)) return false;
  if (value.page !== undefined && !placements(value.page)) return false;
  return ["seen", "history", "bookmarks", "exported"].every((key) => {
    const rows = value[key];
    return rows === undefined || (Array.isArray(rows) && rows.every(id));
  });
}

function invalidPosition(): never {
  throw Error("Invalid transfer position. Restore cancelled.");
}

function transferPosition(values: Record<string, string | null>) {
  const raw = values[TRANSFER_POSITION_KEY];
  if (Object.keys(values).length !== 1 || typeof raw !== "string") invalidPosition();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    invalidPosition();
  }
  if (
    !record(value) || Object.keys(value).length !== 3 || !uniqueJsonNames(raw) ||
    !Array.isArray(value.seen) || value.seen.length !== 1 ||
    !Array.isArray(value.history) || value.history.length !== 1 ||
    !record(value.page) || Object.keys(value.page).length !== 1
  ) invalidPosition();
  const [[chapter, page]] = Object.entries(value.page);
  if (
    !id(chapter) || typeof page !== "string" || !id(page) ||
    value.seen[0] !== page || value.history[0] !== page
  ) invalidPosition();
  return { chapter, page };
}

// Only active pages can be opened. Resolve the one announced page using
// the reader's grouping rules, without indexing a second copy of the book.
export function validateTransferPosition(
  values: Record<string, string | null>,
  pages: LibraryPiece[],
  shelves: { id: string; name: string }[],
) {
  if (!Object.hasOwn(values, TRANSFER_POSITION_KEY)) return;
  const { chapter, page } = transferPosition(values);
  const target = pages.find((row) => row.id === page);
  const shelf = shelves.find((row) => row.id === target?.shelfId);
  if (!target || !shelf ||
      buildLibrary([target], [shelf], new Set(), "unsorted")[0]?.chapters[0]?.key !== chapter)
    invalidPosition();
}

function reader(value: unknown) {
  return (
    record(value) &&
    readingOptions(value) &&
    (value.mode === undefined ||
      value.mode === "single" ||
      value.mode === "spread" ||
      value.mode === "scroll") &&
    (value.trim === undefined || validReaderTrim(value.trim)) &&
    (value.cover === undefined || typeof value.cover === "boolean")
  );
}

function blocked(value: unknown) {
  const hashes = (rows: unknown) =>
    Array.isArray(rows) &&
    rows.every(
      (hash) => typeof hash === "string" && /^[a-f0-9]{16}$/i.test(hash),
    );
  // Legacy backups stored an unscoped list rather than a map by shelf.
  return hashes(value) || (record(value) && Object.values(value).every(hashes));
}

function validate(key: string, raw: string) {
  switch (key) {
    case EXPORT_HISTORY_KEY:
      readExports(raw);
      break;
    case NOTEBOOK_KEY:
      readNotes({ getItem: () => raw });
      break;
    case SERIES_METADATA_KEY:
      decodeSeriesRecords(raw);
      break;
    case STUDIO_KEY:
      readVolumes(raw);
      break;
    case WAITING_KEY:
      readWaiting(raw);
      break;
    case PROGRESS_KEY:
      if (!progress(JSON.parse(raw))) return false;
      break;
    case "vitrine-covers":
      if (!placements(JSON.parse(raw))) return false;
      break;
    case "vitrine-blocked-hashes":
      if (!blocked(JSON.parse(raw))) return false;
      break;
    case "vitrine-theme":
      return ["archive", "midnight", "mono"].includes(raw);
    default:
      // The restore panel applies an allowlist. Ignore unfamiliar keys.
      if (!key.startsWith("vitrine-reader:")) return true;
      if (!reader(JSON.parse(raw))) return false;
  }
  return uniqueJsonNames(raw);
}

/** Read-only preflight. Call before changing local storage or IndexedDB. */
export function validateBackupPreferences(
  values: Record<string, string | null>,
): void {
  if (!record(values)) throw new Error("Invalid backup preferences.");
  if (Object.hasOwn(values, TRANSFER_POSITION_KEY)) {
    transferPosition(values);
    return;
  }
  for (const [key, raw] of Object.entries(values)) {
    if (raw === null) continue;
    // Unknown extension names and reader shelf IDs may contain private
    // text. Only a known setting name may appear in a validation error.
    if (typeof raw !== "string") throw Error("Invalid backup preferences.");
    try {
      if (validate(key, raw)) continue;
    } catch {
      // Do not expose note contents or other raw data in parser errors.
    }
    const setting = key.startsWith("vitrine-reader:") ? "vitrine-reader" : key;
    throw new Error(
      "Invalid backup preference " + setting + ". Restore cancelled.",
    );
  }
}

// A v1 writer may predate the notebook, Studio or individual reader options.
// Apply explicit resets, but never infer a deletion from an omitted key.
export function preferenceChanges(
  values: Record<string, string | null>,
  allowed: readonly string[],
  storage: Pick<Storage, "getItem">,
) {
  validateBackupPreferences(values);
  if (Object.hasOwn(values, TRANSFER_POSITION_KEY)) {
    if (!allowed.includes(PROGRESS_KEY)) return [];
    const { chapter, page } = transferPosition(values);
    const before = storage.getItem(PROGRESS_KEY);
    // Refuse to overwrite unreadable browser data or duplicate JSON fields.
    validateBackupPreferences({ [PROGRESS_KEY]: before });
    const prior = JSON.parse(before ?? "{}");
    const seen: string[] = prior.seen ?? [];
    const history: string[] = prior.history ?? [];
    const after = JSON.stringify({
      ...prior,
      seen: seen.includes(page) ? seen : [...seen, page],
      history: [page, ...history.filter((id) => id !== page)].slice(0, 60),
      page: { ...prior.page, [chapter]: page },
    });
    return before === after ? [] : [{ key: PROGRESS_KEY, before, after }];
  }
  return [...new Set(allowed)]
    .filter((key) => Object.hasOwn(values, key))
    .map((key) => ({ key, before: storage.getItem(key), after: values[key] }))
    .filter((change) => change.before !== change.after);
}
