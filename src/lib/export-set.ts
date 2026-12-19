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

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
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
export async function zipStored(files: NamedFile[]): Promise<Blob> {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const data = new Uint8Array(await file.blob.arrayBuffer());
    const name = encoder.encode(file.name);
    const crc = crc32(data);
    const local = join([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      name,
      data,
    ]);
    const central = join([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name,
    ]);
    offset += local.length;
    locals.push(local);
    centrals.push(central);
  }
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
  const body = join([...locals, centralBytes, end]);
  return new Blob([new Uint8Array(body)], { type: "application/zip" });
}

type Writable = { write(data: Blob): Promise<void>; close(): Promise<void> };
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

export async function cbzStored(files: NamedFile[]): Promise<Blob> {
  const zip = await zipStored(files);
  return zip.slice(0, zip.size, "application/vnd.comicbook+zip");
}

export async function pickDirectory(): Promise<Directory> {
  const pick = directoryPicker();
  if (!pick) throw new Error("This browser has no folder picker. Download the zip instead.");
  return pick({ mode: "readwrite" });
}

async function placeFile(directory: Directory, name: string): Promise<{ createWritable(): Promise<Writable> }> {
  const parts = name.split("/").filter(Boolean);
  const file = parts.pop() || "picture.jpg";
  let folder = directory;
  if (folder.getDirectoryHandle) {
    for (const part of parts) {
      const openFolder = folder.getDirectoryHandle;
      if (!openFolder) break;
      folder = await openFolder.call(folder, part, { create: true });
    }
    return folder.getFileHandle(file, { create: true });
  }
  return directory.getFileHandle(parts.concat(file).join("-"), { create: true });
}

export async function writeDirectory(
  directory: Directory,
  files: NamedFile[],
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  let cursor = 0;
  let done = 0;
  const lanes = Math.min(4, files.length);
  const worker = async () => {
    while (cursor < files.length) {
      const file = files[cursor];
      cursor += 1;
      if (!file) continue;
      const handle = await placeFile(directory, file.name);
      const writable = await handle.createWritable();
      await writable.write(file.blob);
      await writable.close();
      done += 1;
      onProgress?.(done, files.length);
    }
  };
  await Promise.all(Array.from({ length: lanes }, () => worker()));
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

