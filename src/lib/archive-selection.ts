import { readPart } from "./read-part.ts";
import { MAX_ENTRIES, MAX_IMAGE, isBookArchive, readImportData } from "./book-import.ts";
import type { FolderFile } from "./folder-import.ts";

const MiB = 1024 * 1024;

// Bound the directory before asking the ZIP reader to allocate or parse it.
// Only single-disk classic and ZIP64 archives with conventional trailers.
async function entryCount(file: Blob, signal?: AbortSignal) {
  const tail = new DataView(await readImportData(() => readPart(file, file.slice(-65633), signal), signal));
  const end = tail.byteLength;
  const u16 = (i: number) => tail.getUint16(i, true);
  const u32 = (i: number) => tail.getUint32(i, true);
  const u64 = (i: number) => Number(tail.getBigUint64(i, true));
  for (let i = end - 22; i >= 0; i--) {
    if (u32(i) !== 0x06054b50 || i + 22 + u16(i + 20) !== end) continue;
    let count = u16(i + 10),
      bytes = u32(i + 12),
      offset = u32(i + 16);
    let start = file.size - end + i;
    if (i >= 20 && u32(i - 20) === 0x07064b50) {
      const z = i - 76;
      if (
        z < 0 ||
        u32(z) !== 0x06064b50 ||
        u64(z + 4) !== 44 ||
        u32(i - 16) !== 0 ||
        u64(i - 12) !== start - 76 ||
        u32(i - 4) !== 1 ||
        u32(z + 16) !== 0 ||
        u32(z + 20) !== 0 ||
        u64(z + 24) !== u64(z + 32)
      )
        break;
      count = u64(z + 32);
      bytes = u64(z + 40);
      offset = u64(z + 48);
      start -= 76;
    } else if (u32(i + 4) !== 0 || u16(i + 8) !== count) break;
    if (count > MAX_ENTRIES || bytes > 8 * MiB || offset + bytes !== start) break;
    return count;
  }
  throw Error(
    "Choose an intact single-volume ZIP or ZIP64 with up to 4,096 entries and an 8 MiB directory.",
  );
}

export async function archiveFiles(file: File, signal?: AbortSignal): Promise<FolderFile[]> {
  signal?.throwIfAborted();
  if (!isBookArchive(file) || file.size > 8 * 1024 * MiB)
    throw Error("Choose a ZIP or CBZ up to 8 GiB.");
  const count = await entryCount(file, signal);
  signal?.throwIfAborted();
  const { ZipReader, BlobReader } = await import("@zip.js/zip.js/lib/zip-core-custom.js");
  const reader = new ZipReader(new BlobReader(file), {
    useWebWorkers: false,
    // Refuse ambiguous directories before preview. On extraction also compare
    // the local name and streamed descriptor against the selected entry.
    strictness: "strict",
    checkOverlappingEntry: true,
    checkCrc32: true,
  });
  const entries = await readImportData(() => reader.getEntries({ signal }), signal);
  signal?.throwIfAborted();
  if (entries.length !== count) throw Error("Inconsistent archive directory.");
  const root = file.name.replace(/\.(cbz|zip)$/i, "") || "Archive";
  const files: FolderFile[] = [];
  const seen = new Set<string>();
  let metadata = 0;
  for (const entry of entries) {
    if (entry.directory) continue;
    const path = entry.filename.normalize("NFC");
    const key = path.toLowerCase();
    if (
      seen.has(key) ||
      path.split("/").some((p) => !p || p === "." || p === ".." || /[\\:\0]/.test(p))
    )
      throw Error("Unsafe or duplicate path in archive.");
    seen.add(key);
    if (entry.encrypted) throw Error("Encrypted archives are not supported.");
    const name = path.split("/").at(-1)!;
    const size = entry.uncompressedSize;
    if (!Number.isSafeInteger(size) || size < 0) throw Error("Invalid archive entry size.");
    if (/^comicinfo\.xml$/i.test(name) && (metadata += size) > 8 * MiB)
      throw Error("Combined ComicInfo files exceed 8 MiB.");
    files.push({
      name,
      size,
      webkitRelativePath: root + "/" + path,
      archive: true,
      async arrayBuffer(readSignal?: AbortSignal) {
        readSignal?.throwIfAborted();
        if (!size || size > MAX_IMAGE) throw Error("Choose pages up to 32 MiB.");
        const bytes = new Uint8Array(size);
        let cursor = 0;
        const sink = new WritableStream<Uint8Array>({
          write(chunk) {
            readSignal?.throwIfAborted();
            if (cursor + chunk.length > size) throw Error("Expanded entry exceeds declared size.");
            bytes.set(chunk, cursor);
            cursor += chunk.length;
          },
        });
        await readImportData(() => entry.getData(sink, { signal: readSignal }), readSignal);
        readSignal?.throwIfAborted();
        if (cursor !== size) throw Error("Incomplete archive entry.");
        return bytes.buffer;
      },
    });
  }
  return files;
}
