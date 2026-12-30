import { readBlob, readPart } from "./read-part.ts";
import { detachStoredBlobs } from "./page-digest.ts";
import { uniqueJsonNames } from "./backup-json.ts";
import { TRANSFER_POSITION_KEY, validateBackupPreferences, validateTransferPosition } from "./backup-preferences.ts";
import { inspectRawRecords } from "./audit-storage.ts";
import type { Piece, Shelf } from "./cabinet-store.ts";
import type { ImportArchive } from "./import-journal.ts";
export type CabinetCopy = {
  shelves: Shelf[];
  pages: (Piece & { blob: Blob })[];
  journal: ImportArchive;
  preferences: Record<string, string | null>;
};
export type BackupProgress = {
  phase: "base" | "verify" | "encode";
  completed: number;
  total: number;
};
export type BackupOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: BackupProgress) => void;
};

// Count binary parts, including originals, held images and base references.
// Reaching the last part does not imply the manifest has passed validation.
function track(options: BackupOptions, phase: BackupProgress["phase"], total: number) {
  const { signal, onProgress } = options;
  let lastYield = performance.now();
  return async (completed: number) => {
    signal?.throwIfAborted();
    onProgress?.({ phase, completed, total });
    signal?.throwIfAborted();
    // A run of cached hashes or references may complete without any I/O.
    // Give the browser a turn to paint progress and dispatch cancellation.
    // The final report can precede a long synchronous manifest parse even
    // when the last part was quick or the backup contains no binary parts.
    if (
      (signal && completed === total) ||
      ((signal || onProgress) && performance.now() - lastYield >= 50)
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      lastYield = performance.now();
    }
  };
}

async function sum(blob: Blob | ArrayBuffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const input = blob instanceof Blob ? await readBlob(blob, signal) : blob;
  signal?.throwIfAborted();
  const bytes = await crypto.subtle.digest("SHA-256", input);
  signal?.throwIfAborted();
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
}
type Part = { size: number; type: string; hash: string; fromBase?: true };
type FullBackup = { digest: string; byHash: Map<string, Blob>; version: number };

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validInventory(items: unknown): items is string[] {
  return Array.isArray(items) && items.every(nonempty) && new Set(items).size === items.length;
}

// Check records before offering Restore. A valid file checksum can still cover
// an invalid journal, for example from an interrupted or older migration.
function invalidRecord(detail = "records"): never {
  throw Error("Invalid Vitrine backup " + detail + ".");
}

function validateStructure(data: CabinetCopy) {
  if (
    !data ||
    !Array.isArray(data.shelves) ||
    !Array.isArray(data.pages) ||
    !Array.isArray(data.journal?.jobs) ||
    !Array.isArray(data.journal?.quarantine) ||
    !data.preferences ||
    typeof data.preferences !== "object" ||
    Array.isArray(data.preferences)
  )
    invalidRecord();
  validateBackupPreferences(data.preferences);
  const { jobs, quarantine } = data.journal;
  const urls = new Set<string>();
  for (const job of jobs) {
    if (
      !nonempty(job?.url) ||
      urls.has(job.url) ||
      !nonempty(job.shelfId) ||
      typeof job.label !== "string" ||
      typeof job.reason !== "string" ||
      !["pending", "incomplete", "complete", "unverified"].includes(job.state) ||
      !validInventory(job.expected) ||
      !validInventory(job.missing)
    )
      invalidRecord("import job");
    const expected = new Set(job.expected);
    if (
      job.missing.some((url) => !expected.has(url)) ||
      (job.state === "complete" && (!expected.size || job.missing.length))
    )
      invalidRecord("source inventory");
    urls.add(job.url);
  }
  // Held pages have PieceInput metadata, without the fields assigned on save.
  // Project them into the same read-only validation path as stored pages.
  const heldIds = new Set<string>();
  const held = quarantine.map((page) => {
    if (
      !nonempty(page?.id) ||
      heldIds.has(page.id) ||
      !nonempty(page.rowKey) ||
      typeof page.reason !== "string" ||
      !(page.input?.blob instanceof Blob)
    )
      invalidRecord("held page");
    heldIds.add(page.id);
    return { ...page.input, id: page.id, savedAt: 0, bytes: page.input.blob.size };
  });
  const records = inspectRawRecords(data.shelves, [...data.pages, ...held]);
  if (records.issues.some((issue) => issue.severity === "error")) invalidRecord("shelf or page metadata");
  const shelves = new Set(data.shelves.map((s) => s.id));
  if (
    !shelves.has("unsorted") ||
    shelves.size !== data.shelves.length ||
    new Set(data.pages.map((p) => p.id)).size !== data.pages.length ||
    data.pages.some((page) => !shelves.has(page.shelfId))
  )
    invalidRecord();

  validateTransferPosition(data.preferences, data.pages, data.shelves);
  return records;
}

function validateRecords(data: CabinetCopy, hashes: Map<Blob, string>, parts: number) {
  const records = validateStructure(data);
  // Reuse the verified file parts, including parts resolved from a full base.
  // A repair can legitimately retain dormant text for the previous image.
  // Transport integrity cannot prove images still match their imports.
  // Undo history may intentionally contain damage.
  // Earlier writers can restore the pixels but lose the original text on
  // Undo. Include legacy dormant layers, nested originals and held pages.
  let hasRevisionText = false;
  const integrity = { mismatched: 0, unverified: 0 };
  let recognized = 0;
  for (const page of records.pages) {
    if (page.imageHistory?.some((image) =>
      image.pageText || (page.pageText && page.pageText.digest === image.sourceDigest),
    )) hasRevisionText = true;
    recognized++;
    if (page.pdfSource) recognized++;
    for (const version of page.imageHistory ?? []) if (version.blob) recognized++;
    if (!page.sourceDigest) integrity.unverified++;
    else if (hashes.get(page.blob) !== page.sourceDigest) integrity.mismatched++;
    if (page.pdfSource && hashes.get(page.pdfSource.blob) !== page.pdfSource.digest)
      invalidRecord("original PDF checksum");
    if (
      page.pageText &&
      page.pageText.digest === page.sourceDigest &&
      hashes.get(page.blob) !== page.pageText.digest
    )
      invalidRecord("indexed image checksum");
    for (const original of page.originals ?? []) records.pages.push(original);
  }
  // Require a recognized destination for every part. An extension field
  // must not silently consume a held image or a stitched original.
  if (recognized !== parts) invalid();
  return { integrity, hasRevisionText };
}

function readRecords(json: string, blobs: Blob[]): CabinetCopy {
  // Both v1 writers assign a distinct part for each occurrence, even
  // when bytes or digests are shared. Never drop a verified original.
  const used = new Uint8Array(blobs.length);
  let references = 0;
  const data: CabinetCopy = parseBackup(json, (_, v) => {
    if (!v || typeof v !== "object" || !Object.hasOwn(v, "imagePart")) return v;
    if (!Number.isSafeInteger(v.imagePart) || Object.keys(v).length !== 1) invalid();
    references++;
    used[v.imagePart] = 1;
    return blobs[v.imagePart] ?? invalid();
  });
  if (references !== blobs.length || used.includes(0)) {
    // Preserve the actionable preferences diagnostic for a reference
    // supplied in place of the settings dictionary.
    if (data?.preferences instanceof Blob) validateBackupPreferences(data.preferences);
    invalid();
  }
  return data;
}

// Deltas are relative to one independently verified full backup. Preserve a
// complete current manifest (including deletions) and omit unchanged bytes.
// The base index binds metadata and every ordered image digest.
export async function encodeBackup(data: CabinetCopy, full?: Blob, options: BackupOptions = {}) {
  options.signal?.throwIfAborted();
  // Snapshot before base verification or progress callbacks yield to edits.
  // The serialized metadata and its binary parts must describe the same instant.
  // Reject invalid raw values before JSON can coerce or omit them.
  // Only this encoder may create a binary reference in the manifest.
  validateStructure(data);
  const parts: Blob[] = [];
  const json = JSON.stringify(data, (_, value) => {
    if (value instanceof Blob) return { imagePart: parts.push(value) - 1 };
    if (value && typeof value === "object" && Object.hasOwn(value, "imagePart")) invalid();
    return value;
  });
  const base = full ? await verifyBase(full, options) : undefined;
  const images: Part[] = [];
  const payload: Blob[] = [];
  const hashes = new Map<Blob, string>();
  // A WebKit download may still be reading after the user edits a page.
  // Retain only emitted parts, using the same bytes already read for hashing.
  const owned = detachStoredBlobs() ? new Map<Blob, Blob>() : undefined;
  const report = track(options, "encode", parts.length);
  await report(0);
  for (const part of parts) {
    // Detachment reads the source before sum() can check a deferred stop.
    options.signal?.throwIfAborted();
    if (!part.size) throw Error("Cannot back up an empty image.");
    const bytes = owned && !hashes.has(part) ? await readBlob(part, options.signal) : undefined;
    const hash = hashes.get(part) ?? (await sum(bytes ?? part, options.signal));
    hashes.set(part, hash);
    const item: Part = { size: part.size, type: part.type, hash };
    if (base?.byHash.get(hash)?.size === part.size) item.fromBase = true;
    else {
      if (bytes) owned?.set(part, new Blob([bytes], { type: part.type }));
      payload.push(owned?.get(part) ?? part);
    }
    images.push(item);
    await report(images.length);
  }
  options.signal?.throwIfAborted();
  const { hasRevisionText } = validateRecords(readRecords(json, parts), hashes, parts.length);
  const version = hasRevisionText || base?.version === 2 ? 2 : 1;
  const manifest = new Blob([
    JSON.stringify({
      format: (base ? "vitrine-delta-" : "vitrine-") + version,
      images,
      json,
      base: base?.digest,
    }),
  ]);
  if (manifest.size > 64 * 1024 * 1024) throw Error("Backup index exceeds 64 MiB.");
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, manifest.size);
  return new Blob([length, await sum(manifest, options.signal), manifest, ...payload], {
    type: "application/octet-stream",
  });
}
export async function decodeBackup(
  file: Blob,
  full?: Blob,
  options: BackupOptions = {},
): Promise<CabinetCopy> {
  return (await inspectBackup(file, full, options)).data;
}

// The picker verifies a full file before accepting a delta. Only detached,
// immutable payloads are candidates for reuse. Weak references let a closed
// preview release them even while the full file is still selected.
const verifiedParts = new WeakMap<Blob, Map<string, WeakRef<Blob>>>();

export async function inspectBackup(file: Blob, full?: Blob, options: BackupOptions = {}) {
  const index = await readIndex(file, !!full, options.signal);
  const base = full ? await verifyBase(full, options, index) : undefined;
  const { data, integrity, byHash } = await unpack(file, index, options, base);
  if (!base && typeof WeakRef !== "undefined") {
    const parts = new Map<string, WeakRef<Blob>>();
    for (const [hash, blob] of byHash) parts.set(hash, new WeakRef(blob));
    verifiedParts.set(file, parts);
  }
  return { data, integrity };
}

// A fresh desktop transfer only needs a verified export, not a second set
// of detached images. Keep slices inside validation and never return them
// to a caller that might persist file-backed bytes after a drive disconnects.
export async function verifyTransferBackup(
  file: Blob,
  expected: readonly { notes: string; sourceDigest?: string }[],
  signal?: AbortSignal,
  progress?: string | null,
): Promise<void> {
  const order = expected.map(({ notes, sourceDigest }) => ({ notes, sourceDigest }));
  const index = await readIndex(file, false, signal);
  const { data, integrity } = await unpack(file, index, { signal }, undefined, new Set());
  signal?.throwIfAborted();
  if (
    integrity.mismatched ||
    integrity.unverified ||
    data.preferences[TRANSFER_POSITION_KEY] !== progress ||
    data.pages.length !== order.length ||
    data.pages.some((page, i) =>
      page.sourceDigest !== order[i].sourceDigest || page.notes !== order[i].notes || page.order !== i
    )
  )
    throw Error("Incomplete desktop transfer.");
}

function invalid(): never {
  throw Error("Invalid, damaged or unsupported Vitrine backup.");
}

// JSON.parse can include snippets of the archive in its diagnostic. Decode
// strictly so malformed UTF-8 cannot silently alter stored titles or notes.
function parseBackup(input: ArrayBuffer | string, reviver?: Parameters<typeof JSON.parse>[1]) {
  try {
    const text =
      typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
    const parsed = JSON.parse(text, reviver);
    if (!uniqueJsonNames(text)) invalid();
    return parsed;
  } catch {
    invalid();
  }
}

async function readIndex(file: Blob, delta: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (file.size < 68) invalid();
  const len = new DataView(await readPart(file, file.slice(0, 4), signal)).getUint32(0);
  signal?.throwIfAborted();
  if (len > 64 * 1024 * 1024 || len + 68 > file.size) invalid();
  const offset = len + 68;
  const index = await readPart(file, file.slice(68, offset), signal);
  const digest = await sum(index, signal);
  const expected = new TextDecoder().decode(await readPart(file, file.slice(4, 68), signal));
  signal?.throwIfAborted();
  if (digest !== expected) invalid();
  const { format, images, json, base: required } = parseBackup(index) ?? invalid();
  const prefix = delta ? "vitrine-delta-" : "vitrine-";
  const version = format === prefix + "2" ? 2 : 1;
  if (
    format !== prefix + version ||
    (delta && (typeof required !== "string" || !/^[a-f0-9]{64}$/.test(required))) ||
    !Array.isArray(images) ||
    typeof json !== "string"
  )
    invalid();
  // Check the whole table before asking for any image bytes. In particular,
  // a malformed delta must not start a potentially large base scan.
  let remaining = file.size - offset;
  for (const part of images) {
    if (
      !part ||
      !Number.isSafeInteger(part.size) ||
      part.size < 1 ||
      typeof part.type !== "string" ||
      typeof part.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(part.hash)
    )
      invalid();
    if (part.fromBase !== undefined) {
      if (!delta || part.fromBase !== true) invalid();
    } else {
      if (part.size > remaining) invalid();
      remaining -= part.size;
    }
  }
  if (remaining !== 0) invalid();
  return { offset, digest, images: images as Part[], json, required, version };
}

type Index = Awaited<ReturnType<typeof readIndex>>;

// A compatible base is always verified in full, including records and deleted pages.
// Only the selected delta's references need detached bytes. Encoding needs
// just the digest and part sizes; discard the base metadata after validation.
async function verifyBase(file: Blob, options: BackupOptions, delta?: Index): Promise<FullBackup> {
  const index = await readIndex(file, false, options.signal);
  const retain = new Set<string>();
  // Decline an incompatible pair from its checked indexes before reading
  // gigabytes of images. A matching pair still needs every payload verified.
  if (delta) {
    if (delta.required !== index.digest) {
      // Preserve the specific settings diagnostic when a damaged notebook
      // or other preference is the reason this full file no longer matches.
      validateBackupPreferences(parseBackup(index.json)?.preferences);
      throw Error(
        "This incremental backup needs a different full backup. Verify the matching full file first.",
      );
    }
    const sizes = new Map<string, number>();
    for (const part of index.images) sizes.set(part.hash, part.size);
    for (const part of delta.images) {
      if (!part.fromBase) continue;
      if (sizes.get(part.hash) !== part.size) invalid();
      retain.add(part.hash);
    }
  }
  const { byHash } = await unpack(file, index, options, undefined, retain);
  return { digest: index.digest, byHash, version: index.version };
}

async function unpack(
  file: Blob,
  index: Index,
  options: BackupOptions,
  base?: FullBackup,
  retain?: Set<string>,
) {
  let { offset } = index;
  const { images, json } = index;
  const blobs: Blob[] = [];
  const byHash = new Map<string, Blob>();
  const hashes = new Map<Blob, string>();
  const report = track(options, retain ? "base" : "verify", images.length);
  await report(0);
  for (const { size, type, hash, fromBase } of images) {
    // Cancellation may have arrived between the progress callback and the
    // continuation of its await. Check before touching the next file slice.
    options.signal?.throwIfAborted();
    let part: Blob;
    if (fromBase !== undefined) {
      const existing = base?.byHash.get(hash);
      if (fromBase !== true || !existing || existing.size !== size) invalid();
      part = existing.slice(0, size, type);
    } else {
      if (size > file.size - offset) invalid();
      // A File slice can still depend on a removable drive. Only pass the
      // exact bytes we checked to IndexedDB, never a reference to the file.
      const slice = file.slice(offset, offset + size, type);
      const bytes = await readPart(file, slice, options.signal);
      if (bytes.byteLength !== size || (await sum(bytes, options.signal)) !== hash) invalid();
      // Never skip verification of a repeated payload. Share immutable bytes
      // only after checking this occurrence, preserving its own MIME type.
      // Always re-read and hash the current medium, even on a cache hit.
      const previous =
        byHash.get(hash) ??
        (retain?.has(hash) ? verifiedParts.get(file)?.get(hash)?.deref() : undefined);
      if (retain && !retain.has(hash)) part = slice;
      // A prior preview can expose its Blob wrapper to application code.
      // Invoke the platform method directly, ignoring instance overrides.
      else if (previous?.size === size) part = Blob.prototype.slice.call(previous, 0, size, type);
      else part = new Blob([bytes], { type });
      offset += size;
    }
    blobs.push(part);
    if (!byHash.has(hash)) byHash.set(hash, part);
    hashes.set(part, hash);
    await report(blobs.length);
  }
  options.signal?.throwIfAborted();
  if (offset !== file.size) invalid();
  const data = readRecords(json, blobs);
  const { integrity } = validateRecords(data, hashes, blobs.length);
  return { data, byHash, integrity };
}
