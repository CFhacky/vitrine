import { uniqueJsonNames } from "./backup-json.ts";
import { EXPORT_HISTORY_KEY, readExports } from "./export-history.ts";
import { validReadingList } from "./read-later.ts";
import { validReaderTrim } from "./reader-trim.ts";
import { NOTEBOOK_KEY, readNotes } from "./notebook.ts";
import { SERIES_METADATA_KEY, decodeSeriesRecords } from "./series-metadata.ts";
import { STUDIO_KEY, readVolumes } from "./studio.ts";
import { WAITING_KEY, readWaiting } from "./waiting-imports.ts";

// Keep capture, restore and startup recovery on the same set of keys.
// Shelf-specific reader settings are collected separately by shelf ID.
export const backupKeys: readonly string[] = [
  EXPORT_HISTORY_KEY, SERIES_METADATA_KEY, WAITING_KEY, STUDIO_KEY, NOTEBOOK_KEY,
  "vitrine-progress", "vitrine-covers", "vitrine-theme", "vitrine-blocked-hashes",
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
    case "vitrine-progress":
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
  return [...new Set(allowed)]
    .filter((key) => Object.hasOwn(values, key))
    .map((key) => ({ key, before: storage.getItem(key), after: values[key] }))
    .filter((change) => change.before !== change.after);
}
