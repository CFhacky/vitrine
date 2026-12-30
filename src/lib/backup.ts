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

// Deltas are relative to one independently verified full backup. Preserve a
// complete current manifest (including deletions) and omit unchanged bytes.
// The base index binds metadata and every ordered image digest.

export async function encodeBackup(data: CabinetCopy, full?: Blob) {
  const base = full ? await unpack(full) : undefined;
  const parts: Blob[] = [];
  const json = JSON.stringify(data, (_, value) =>
    value instanceof Blob ? { imagePart: parts.push(value) - 1 } : value,
  );
  const images: Part[] = [];
  const payload: Blob[] = [];
  for (const part of parts) {
    if (!part.size) throw Error("Cannot back up an empty image.");
    const hash = await sum(part);
    const item: Part = { size: part.size, type: part.type, hash };
    if (base?.byHash.get(hash)?.size === part.size) item.fromBase = true;
    else payload.push(part);
    images.push(item);
  }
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
  const base = full ? await unpack(full) : undefined;
  return (await unpack(file, base)).data;
}

async function unpack(file: Blob, base?: FullBackup) {
  function invalid(): never {
    throw Error("Invalid, damaged or unsupported Vitrine backup.");
  }
  if (file.size < 68) invalid();
  const len = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
  if (len > 64 * 1024 * 1024 || len + 68 > file.size) invalid();
  let offset = len + 68;
  const index = new Blob([await file.slice(68, offset).arrayBuffer()]);
  const digest = await sum(index);
  if (digest !== (await file.slice(4, 68).text())) invalid();
  const { format, images, json, base: required } = JSON.parse(await index.text());
  if (
    format !== (base ? "vitrine-delta-1" : "vitrine-1") ||
    !Array.isArray(images) ||
    typeof json !== "string"
  )
    invalid();
  if (base && required !== base.digest)
    throw Error(
      "This incremental backup needs a different full backup. Verify the matching full file first.",
    );
  const blobs: Blob[] = [];
  const byHash = new Map<string, Blob>();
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
      const bytes = await file.slice(offset, offset + size).arrayBuffer();
      if (bytes.byteLength !== size || (await sum(bytes)) !== hash) invalid();
      part = new Blob([bytes], { type });
      offset += size;
    }
    blobs.push(part);
    byHash.set(hash, part);
  }
  if (offset !== file.size) invalid();
  const data: CabinetCopy = JSON.parse(json, (_, v) => {
    if (!v || typeof v !== "object" || !Object.hasOwn(v, "imagePart")) return v;
    if (!Number.isSafeInteger(v.imagePart) || Object.keys(v).length !== 1) invalid();
    return blobs[v.imagePart] ?? invalid();
  });
  const shelves = new Set(data.shelves.map((s) => s.id));
  if (
    data.shelves.some((s) => typeof s.id !== "string" || typeof s.name !== "string") ||
    shelves.size !== data.shelves.length ||
    !shelves.has("unsorted") ||
    new Set(data.pages.map((p) => p.id)).size !== data.pages.length ||
    data.pages.some(
      (p) =>
        !(p.blob instanceof Blob) ||
        !shelves.has(p.shelfId) ||
        typeof p.id !== "string" ||
        typeof p.title !== "string" ||
        !Array.isArray(p.tags),
    ) ||
    !Array.isArray(data.journal.jobs) ||
    data.journal.quarantine.some((p) => !(p.input.blob instanceof Blob)) ||
    !data.preferences
  )
    invalid();
  return { data, digest, byHash };
}
