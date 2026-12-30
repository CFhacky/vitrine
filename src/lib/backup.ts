import { inspectRawRecords } from "./audit-storage.ts";
import type { Piece, Shelf } from "./cabinet-store.ts";
import type { ImportArchive } from "./import-journal.ts";
export type CabinetCopy = {
  shelves: Shelf[];
  pages: (Piece & { blob: Blob })[];
  journal: ImportArchive;
  preferences: Record<string, string | null>;
};
async function sum(blob: Blob | ArrayBuffer) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    blob instanceof Blob ? await blob.arrayBuffer() : blob,
  );
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
}
type Part = { size: number; type: string; hash: string; fromBase?: true };
type FullBackup = { digest: string; byHash: Map<string, Blob> };

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validInventory(items: unknown): items is string[] {
  return Array.isArray(items) && items.every(nonempty) && new Set(items).size === items.length;
}

// Check records before offering Restore. A valid file checksum can still cover
// an invalid journal, for example from an interrupted or older migration.
function validateRecords(data: CabinetCopy, hashes: Map<Blob, string>) {
  const invalid = (detail = "records"): never => {
    throw Error("Invalid Vitrine backup " + detail + ".");
  };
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
    invalid();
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
      invalid("import job");
    const expected = new Set(job.expected);
    if (
      job.missing.some((url) => !expected.has(url)) ||
      (job.state === "complete" && (!expected.size || job.missing.length))
    )
      invalid("source inventory");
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
      invalid("held page");
    heldIds.add(page.id);
    return { ...page.input, id: page.id, savedAt: 0, bytes: page.input.blob.size };
  });
  const records = inspectRawRecords(data.shelves, [...data.pages, ...held]);
  if (records.issues.some((issue) => issue.severity === "error")) invalid("shelf or page metadata");
  const shelves = new Set(data.shelves.map((s) => s.id));
  if (
    !shelves.has("unsorted") ||
    shelves.size !== data.shelves.length ||
    new Set(data.pages.map((p) => p.id)).size !== data.pages.length ||
    data.pages.some((page) => !shelves.has(page.shelfId))
  )
    invalid();

  // Reuse the verified file parts, including parts resolved from a full base.
  // A repair can legitimately retain dormant text for the previous image.
  // Transport integrity cannot prove images still match their imports.
  // Undo history may intentionally contain damage.
  const integrity = { mismatched: 0, unverified: 0 };
  for (const page of records.pages) {
    if (!page.sourceDigest) integrity.unverified++;
    else if (hashes.get(page.blob) !== page.sourceDigest) integrity.mismatched++;
    if (page.pdfSource && hashes.get(page.pdfSource.blob) !== page.pdfSource.digest)
      invalid("original PDF checksum");
    if (
      page.pageText &&
      page.pageText.digest === page.sourceDigest &&
      hashes.get(page.blob) !== page.pageText.digest
    )
      invalid("indexed image checksum");
    for (const original of page.originals ?? []) records.pages.push(original);
  }
  return integrity;
}

// Deltas are relative to one independently verified full backup. Preserve a
// complete current manifest (including deletions) and omit unchanged bytes.
// The base index binds metadata and every ordered image digest.

export async function encodeBackup(data: CabinetCopy, full?: Blob) {
  const base = full ? await verifyBase(full, new Set()) : undefined;
  const parts: Blob[] = [];
  const json = JSON.stringify(data, (_, value) =>
    value instanceof Blob ? { imagePart: parts.push(value) - 1 } : value,
  );
  const images: Part[] = [];
  const payload: Blob[] = [];
  const hashes = new Map<Blob, string>();
  for (const part of parts) {
    if (!part.size) throw Error("Cannot back up an empty image.");
    const hash = hashes.get(part) ?? (await sum(part));
    hashes.set(part, hash);
    const item: Part = { size: part.size, type: part.type, hash };
    if (base?.byHash.get(hash)?.size === part.size) item.fromBase = true;
    else payload.push(part);
    images.push(item);
  }
  validateRecords(data, hashes);
  const manifest = new Blob([
    JSON.stringify({
      format: base ? "vitrine-delta-1" : "vitrine-1",
      images,
      json,
      base: base?.digest,
    }),
  ]);
  if (manifest.size > 64 * 1024 * 1024) throw Error("Backup index exceeds 64 MiB.");
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, manifest.size);
  return new Blob([length, await sum(manifest), manifest, ...payload], {
    type: "application/octet-stream",
  });
}
export async function decodeBackup(file: Blob, full?: Blob): Promise<CabinetCopy> {
  return (await inspectBackup(file, full)).data;
}

export async function inspectBackup(file: Blob, full?: Blob) {
  const index = await readIndex(file, !!full);
  const needed = new Set<string>();
  if (full) {
    for (const part of index.images) if (part?.fromBase === true) needed.add(part.hash);
  }
  const base = full ? await verifyBase(full, needed) : undefined;
  const { data, integrity } = await unpack(file, index, base);
  return { data, integrity };
}

function invalid(): never {
  throw Error("Invalid, damaged or unsupported Vitrine backup.");
}

async function readIndex(file: Blob, delta: boolean) {
  if (file.size < 68) invalid();
  const len = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
  if (len > 64 * 1024 * 1024 || len + 68 > file.size) invalid();
  const offset = len + 68;
  const index = await file.slice(68, offset).arrayBuffer();
  const digest = await sum(index);
  if (digest !== (await file.slice(4, 68).text())) invalid();
  const { format, images, json, base: required } = JSON.parse(new TextDecoder().decode(index));
  if (
    format !== (delta ? "vitrine-delta-1" : "vitrine-1") ||
    !Array.isArray(images) ||
    typeof json !== "string"
  )
    invalid();
  return { offset, digest, images: images as Part[], json, required };
}

type Index = Awaited<ReturnType<typeof readIndex>>;

// A base is always verified in full, including records and deleted pages.
// Only the selected delta's references need detached bytes. Encoding needs
// just the digest and part sizes; discard the base metadata after validation.
async function verifyBase(file: Blob, retain: Set<string>): Promise<FullBackup> {
  const index = await readIndex(file, false);
  const { byHash } = await unpack(file, index, undefined, retain);
  return { digest: index.digest, byHash };
}

async function unpack(file: Blob, index: Index, base?: FullBackup, retain?: Set<string>) {
  let { offset } = index;
  const { required, images, json } = index;
  if (base && required !== base.digest)
    throw Error(
      "This incremental backup needs a different full backup. Verify the matching full file first.",
    );
  const blobs: Blob[] = [];
  const byHash = new Map<string, Blob>();
  const hashes = new Map<Blob, string>();
  for (const { size, type, hash, fromBase } of images) {
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      typeof type !== "string" ||
      typeof hash !== "string"
    )
      invalid();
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
      const bytes = await slice.arrayBuffer();
      if (bytes.byteLength !== size || (await sum(bytes)) !== hash) invalid();
      // Never skip verification of a repeated payload. Share immutable bytes
      // only after checking this occurrence, preserving its own MIME type.
      const previous = byHash.get(hash);
      if (retain && !retain.has(hash)) part = slice;
      else if (previous?.size === size) part = previous.slice(0, size, type);
      else part = new Blob([bytes], { type });
      offset += size;
    }
    blobs.push(part);
    if (!byHash.has(hash)) byHash.set(hash, part);
    hashes.set(part, hash);
  }
  if (offset !== file.size) invalid();
  const data: CabinetCopy = JSON.parse(json, (_, v) => {
    if (!v || typeof v !== "object" || !Object.hasOwn(v, "imagePart")) return v;
    if (!Number.isSafeInteger(v.imagePart) || Object.keys(v).length !== 1) invalid();
    return blobs[v.imagePart] ?? invalid();
  });
  const integrity = validateRecords(data, hashes);
  return { data, byHash, integrity };
}
