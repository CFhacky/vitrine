import { ExportIssue } from "./export-issue.ts";
import { readBlob } from "./read-part.ts";
import { checkedArchive, type ArchiveFiles } from "./stream-archive.ts";
export type NamedFile = { name: string; blob: Blob };

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/jpeg": "jpg",
};

export function extensionFor(mime: string): string {
  return EXT[mime.split(";")[0]?.trim() || ""] ?? "jpg";
}

export function pictureFileName(title: string, index: number, mime: string, used: Set<string>): string {
  const base = title.replace(/[^\w.-]+/g, " ").trim().replace(/\s+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "picture";
  const ext = extensionFor(mime);
  let name = `${String(index + 1).padStart(3, "0")}-${base}.${ext}`;
  let extra = 2;
  while (used.has(name.toLowerCase())) {
    name = `${String(index + 1).padStart(3, "0")}-${base}-${extra}.${ext}`;
    extra += 1;
  }
  used.add(name.toLowerCase());
  return name;
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function join(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A stored (uncompressed) zip. Pictures are already compressed, so deflate would not help. */
export async function zipStored(
  files: ArchiveFiles,
  signal: AbortSignal = new AbortController().signal,
  progress?: (done: number,total: number) => void,
): Promise<Blob> {
  const encoder = new TextEncoder();
  const tooLarge = () => new ExportIssue("Archive exceeds classic ZIP limits. Save a folder or export smaller batches.");
  if (files.length >= 65535) throw tooLarge();
  let length = 22;
  function account(file: NamedFile) {
    const pathLength = encoder.encode(file.name).length;
    length += 76 + 2 * pathLength + file.blob.size;
    if (length >= 0xffffffff || pathLength > 65535) throw tooLarge();
  }
  signal.throwIfAborted();
  // Eager callers can reject oversized output before reading any image.
  // Rendered images have no encoded size until their turn in the plan.
  if (Array.isArray(files)) files.forEach(account);
  // Reuse the importer’s JSZip CRC implementation. Feed it the previous
  // checksum so a large PDF never needs a second whole-file read buffer.
  const { default: crc32 } = await import("jszip/lib/crc32.js");
  const chunkSize = 1024 * 1024;
  const entries = Array.isArray(files) ? files : checkedArchive(files,signal);
  const locals: BlobPart[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for await (const file of entries) {
    signal.throwIfAborted();
    if (!Array.isArray(files)) account(file);
    const { size, type } = file.blob;
    let crc = 0;
    for (let start = 0; start < size; start += chunkSize) {
      const end = Math.min(start + chunkSize, size);
      const part = size <= chunkSize ? file.blob : file.blob.slice(start, end, type);
      const bytes = new Uint8Array(await readBlob(part, signal));
      signal.throwIfAborted();
      if (bytes.length !== end - start) throw new ExportIssue("Incomplete file read while preparing ZIP.");
      crc = crc32(bytes, crc);
    }
    const name = encoder.encode(file.name);
    const local = join([
      u32(0x04034b50),
      u16(20),
      u16(0x800),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(name.length),
      u16(0),
      name,
    ]);
    const central = join([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0x800),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name,
    ]);
    offset += local.length + size;
    locals.push(new Uint8Array(local), file.blob);
    centrals.push(central);
    progress?.(centrals.length, files.length);
  }
  signal.throwIfAborted();
  const centralBytes = join(centrals);
  const end = join([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(centralBytes.length),
    u32(offset),
    u16(0),
  ]);
  return new Blob([...locals, new Uint8Array(centralBytes), new Uint8Array(end)], { type: "application/zip" });
}

type Writable = { write(data: Blob): Promise<void>; close(): Promise<void>; abort?(reason: unknown): Promise<void> };
type Directory = {
  getFileHandle(name: string, options: { create: boolean }): Promise<{ createWritable(): Promise<Writable> }>;
  getDirectoryHandle?(name: string, options: { create: boolean }): Promise<Directory>;
};

function directoryPicker(): ((options: { mode: "readwrite" }) => Promise<Directory>) | null {
  if (typeof window === "undefined") return null;
  const picker = (window as unknown as { showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<Directory> }).showDirectoryPicker;
  return picker ? picker.bind(window) : null;
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function zipDownloadName(label: string): string {
  const cleaned = label.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "vitrine";
  return `${cleaned}.zip`;
}

export function cbzDownloadName(label: string): string {
  const cleaned = label.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "vitrine";
  return `${cleaned}.cbz`;
}

export async function cbzStored(
  files: ArchiveFiles,
  signal?: AbortSignal,
  progress?: (done: number,total: number) => void,
): Promise<Blob> {
  const zip = await zipStored(files,signal,progress);
  return zip.slice(0, zip.size, "application/vnd.comicbook+zip");
}

export async function pickDirectory(): Promise<Directory> {
  const pick = directoryPicker();
  if (!pick) throw new ExportIssue("This browser has no folder picker. Download the zip instead.");
  return pick({ mode: "readwrite" });
}

async function placeFile(directory: Directory, name: string, signal: AbortSignal): Promise<{ createWritable(): Promise<Writable> }> {
  const parts = name.split("/").filter(Boolean);
  const file = parts.pop() || "picture.jpg";
  let folder = directory;
  if (folder.getDirectoryHandle) {
    for (const part of parts) {
      const openFolder = folder.getDirectoryHandle;
      if (!openFolder) break;
      folder = await openFolder.call(folder, part, { create: true });
      signal.throwIfAborted();
    }
    return folder.getFileHandle(file, { create: true });
  }
  return directory.getFileHandle(parts.concat(file).join("-"), { create: true });
}

export async function writeDirectory(
  directory: Directory,
  files: ArchiveFiles,
  onProgress?: (done: number, total: number) => void,
  parent: AbortSignal = new AbortController().signal,
): Promise<void> {
  const failure = new AbortController();
  const signal = AbortSignal.any([parent, failure.signal]);
  let done = 0;
  const write = async (file: NamedFile) => {
    signal.throwIfAborted();
    const handle = await placeFile(directory,file.name,signal);
    signal.throwIfAborted();
    const writable = await handle.createWritable();
    try {
      signal.throwIfAborted();
      // Wake a pending write so the error path can abort its temporary file.
      // Never race close: once commit starts it may already have succeeded.
      let stop!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener("abort", stop, { once: true });
      });
      try {
        await Promise.race([cancelled, writable.write(file.blob)]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
      signal.throwIfAborted();
      await writable.close();
    } catch (error) {
      failure.abort(error);
      // WritableStream may defer abort settlement behind the same blocked
      // write. Request it now, never close this writer or wait on that queue.
      void writable.abort?.(error).catch(() => {});
      throw error;
    }
    onProgress?.(++done,files.length);
  };
  if (!Array.isArray(files)) {
    for await(const file of checkedArchive(files,signal)) await write(file);
    return;
  }
  let cursor = 0;
  const worker = async () => {
    try {
      while (!signal.aborted && cursor < files.length) await write(files[cursor++]);
    } catch (error) {
      // A removed drive can reject one write while the other three stall.
      // Wake every writer and retain the first reason through cleanup.
      failure.abort(error);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, () => worker()));
  signal.throwIfAborted();
}

export async function deliverSet(
  files: NamedFile[],
  downloadName: string,
  onProgress?: (done: number, total: number) => void,
): Promise<"folder" | "zip"> {
  try {
    const directory = await pickDirectory();
    await writeDirectory(directory, files, onProgress);
    return "folder";
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
  }
  downloadBlob(await zipStored(files), downloadName);
  onProgress?.(files.length, files.length);
  return "zip";
}


