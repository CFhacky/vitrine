import { jpegOrientation } from "./jpeg-orientation.ts";
import { readPart } from "./read-part.ts";
import { digestBytes } from "./page-digest.ts";
import type JSZip from "jszip";
import type { PieceInput } from "./cabinet-store.ts";
import { imageDimensions, sniffImageMime } from "./image-probe.ts";
import { chapterLabel, seriesTitle } from "./library.ts";

const MB = 1024 * 1024;
export const MAX_BOOK = 256 * MB;
export const MAX_IMAGE = 32 * MB;
const MAX_PIXELS = 48_000_000;
export const MAX_ENTRIES = 4096;
export const natural = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});
export const picture = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;

export function isBookArchive(file: Pick<File, "name">) {
  return /\.(cbz|zip)$/i.test(file.name);
}

// Browser errors can quote a local path. Retain only known fixed archive and catalog
// diagnostics, without propagating attached entry or source metadata.
export async function readImportData<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    signal?.throwIfAborted();
    const pending = read();
    if (!signal) return await pending;
    // A detached file can leave Blob.arrayBuffer() pending indefinitely.
    // Stop waiting without letting a late read publish bytes or errors.
    let stop: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    try {
      const value = await Promise.race([pending, cancelled]);
      signal.throwIfAborted();
      return value;
    } finally {
      signal.removeEventListener("abort", stop!);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (
      error instanceof Error &&
      [
        "Image changed or damaged. Original catalog entry retained.",
        "Source volume changed. Reopen the catalog.",
        "Object directory changed. Reopen the catalog.",
        "File changed while reading.",
        "Invalid CRC32",
        "Ambiguous archive",
        "Unsafe filename",
        "Overlapping entry found",
        "File contains encrypted entry",
      ].includes(error.message)
    ) throw Error(error.message);
    throw Error("Could not read the selected file. Check access and select it again.");
  }
}

// JSZip 3.10 exposes per-entry stream helpers and sizes at runtime only.
// Bound the real output as well as declared lengths. Avoid checkCRC32:true,
// which decompresses every entry in parallel before any image policy can run.
type LoadedEntry = JSZip.JSZipObject & {
  _data: { uncompressedSize: number; crc32: number };
  internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
};

function entryBytes(
  entry: LoadedEntry,
  limit: number,
  crc32: (b: Uint8Array) => number,
) {
  const { uncompressedSize: size, crc32: expected } = entry._data;
  if (!Number.isSafeInteger(size) || size < 1 || size > limit)
    throw Error("Empty or oversized entry.");
  const result = new Uint8Array(size);
  let written = 0;
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const stream = entry.internalStream("uint8array");
    stream
      .on("data", (chunk) => {
        if (written + chunk.length > size) {
          stream.pause();
          reject(Error("Expanded entry exceeds declared size."));
          return;
        }
        result.set(chunk, written);
        written += chunk.length;
      })
      .on("error", () => reject(Error("Damaged entry. Choose an intact archive.")))
      .on("end", () => {
        if (written !== size || crc32(result) >>> 0 !== expected >>> 0)
          reject(Error("Damaged entry. Choose an intact archive."));
        else resolve(result);
      })
      .resume();
  });
}

function checkDirectory(raw: ArrayBuffer) {
  const view = new DataView(raw);
  for (
    let i = raw.byteLength - 22;
    i >= Math.max(0, raw.byteLength - 65557);
    i--
  ) {
    if (
      view.getUint32(i, true) !== 0x06054b50 ||
      i + 22 + view.getUint16(i + 20, true) !== raw.byteLength
    )
      continue;
    const count = view.getUint16(i + 10, true);
    if (
      view.getUint32(i + 4, true) !== 0 ||
      count !== view.getUint16(i + 8, true) ||
      count > MAX_ENTRIES ||
      view.getUint32(i + 12, true) > 8 * MB
    )
      throw Error("Choose a single ZIP with at most 4,096 entries.");
    return count;
  }
  throw Error("The ZIP directory is missing or damaged.");
}

function checkSize(
  { width, height }: { width: number; height: number },
  location: string,
) {
  if (width * height > MAX_PIXELS || width < 1 || height < 1)
    throw Error("Invalid or oversized image" + location);
}

function pageInput(
  bytes: Uint8Array<ArrayBuffer>,
  pageNumber?: number,
) {
  const location = pageNumber ? " at page " + pageNumber + "." : ".";
  const mime = sniffImageMime(bytes);
  if (!mime) throw Error("Unrecognized image" + location);
  let size = imageDimensions(bytes);
  if (size) checkSize(size, location);
  if (typeof createImageBitmap !== "function" && size && mime === "image/jpeg" && jpegOrientation(bytes) >= 5) {
    // Native transfers need display coordinates just like a browser decode.
    // Retain the original encoded dimensions in the native catalog.
    size = { width: size.height, height: size.width };
  }
  const blob = new Blob([bytes], { type: mime });
  return { mime, blob, size, location };
}

async function decodePage({ mime, blob, size, location }: ReturnType<typeof pageInput>) {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob).catch(() => {
      throw Error("Unreadable image" + location);
    });
    size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
  }
  if (!size) throw Error("Could not read dimensions" + location);
  checkSize(size, location);
  return { mime, blob, size };
}

export async function previewPage(
  bytes: Uint8Array<ArrayBuffer>,
  pageNumber?: number,
) {
  return decodePage(pageInput(bytes, pageNumber));
}

export async function validatePage(
  bytes: Uint8Array<ArrayBuffer>,
  pageNumber: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  // Blob and Web Crypto snapshot the same byte range before the first
  // await. Avoid a second page-sized arrayBuffer read of the new Blob.
  const input = pageInput(bytes, pageNumber);
  const sourceDigest = await digestBytes(bytes);
  signal?.throwIfAborted();
  const page = await decodePage(input);
  signal?.throwIfAborted();
  return { ...page, sourceDigest };
}

export async function readComicInfo(bytes: Uint8Array) {
  if (bytes.byteLength > 256 * 1024)
    throw Error("ComicInfo file exceeds 256 KiB.");
  const { parse } = await import("node-html-parser");
  const doc = parse(new TextDecoder().decode(bytes));
  return {
    series: doc.querySelector("series")?.text.trim() || "",
    number: doc.querySelector("number")?.text.trim() || "",
    artist:
      doc.querySelector("penciller")?.text.trim() ||
      doc.querySelector("writer")?.text.trim() ||
      "",
  };
}

export type BookPage = Omit<PieceInput, "shelfId">;
type Book = { title: string; chapters: number; pages: BookPage[] };

export async function readBook(file: File, signal?: AbortSignal): Promise<Book> {
  if (!isBookArchive(file) || file.size > MAX_BOOK)
    throw Error("Choose a CBZ or ZIP up to 256 MiB.");
  const data = await readImportData(() => readPart(file, file, signal), signal);
  const count = checkDirectory(data);
  const { default: JSZip } = await import("jszip");
  const { default: crc32 } = await import("jszip/lib/crc32.js");
  // JSZip can include the original entry name in malformed ZIP errors.
  const zip = await JSZip.loadAsync(data).catch(() => {
    throw Error("Could not open this archive. Choose an intact, unencrypted ZIP or CBZ.");
  });
  const entries = Object.values(zip.files) as LoadedEntry[];
  if (entries.length !== count)
    throw Error("Duplicate or ambiguous paths in ZIP.");
  const groups = new Map<string, LoadedEntry[]>();
  const metadata = new Map<string, LoadedEntry>();
  const paths = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    const path = entry.name;
    const key = path.normalize("NFC").toLowerCase();
    if (
      entry.unsafeOriginalName !== path ||
      /^([/\\]|[a-z]:)/i.test(path) ||
      /[\\\0]/.test(path) ||
      paths.has(key)
    )
      throw Error("Unsafe or duplicate archive path.");
    paths.add(key);
    if (/(?:^|\/)(?:__MACOSX\/|\.)/.test(path)) continue;
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (!picture.test(path) && !/(?:^|\/)comicinfo\.xml$/i.test(path)) continue;
    const size = entry._data.uncompressedSize;
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > MAX_IMAGE ||
      (total += size) > MAX_BOOK
    )
      throw Error(
        "Empty entry, image above 32 MiB or expanded book above 256 MiB.",
      );
    if (picture.test(path)) {
      const pages = groups.get(folder) ?? [];
      pages.push(entry);
      groups.set(folder, pages);
    } else metadata.set(folder, entry);
  }
  if (!groups.size) throw Error("No supported pictures in this book.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const bookId = Array.from(digest, (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const base = file.name.replace(/\.(cbz|zip)$/i, "");
  const folders = [...groups.keys()].sort((a, b) => natural.compare(a, b));
  const titleRoots = folders.map((f) =>
    f.includes("/") ? f.split("/")[0] : "",
  );
  const root =
    titleRoots[0] && titleRoots.every((t) => t === titleRoots[0])
      ? titleRoots[0]
      : base;
  const releaseNames = new Set<string>();
  const seriesNames = new Set<string>();
  const pages: BookPage[] = [];

  for (const [i, folder] of folders.entries()) {
    signal?.throwIfAborted();
    const list = groups.get(folder)!;
    const info = metadata.get(folder) ?? metadata.get("");
    let number = "",
      artist = "";
    if (info) {
      const bytes = await entryBytes(info, 256 * 1024, crc32);
      const meta = await readComicInfo(bytes);
      if (meta.series) seriesNames.add(meta.series);
      if (metadata.has(folder) || folders.length === 1) number = meta.number;
      artist = meta.artist;
    }
    if (seriesNames.size > 1)
      throw Error("This ZIP has multiple series. Import one series per book.");
    const leaf = folder.split("/").at(-1) || base;
    const label =
      chapterLabel(leaf) ??
      (number ? chapterLabel("Chapter " + number) : null) ??
      (/^\d+(?:\.\d+)?$/.test(leaf)
        ? "Chapter " + leaf
        : folders.length === 1
          ? chapterLabel(base)
          : null) ??
      "Chapter " + (i + 1);
    if (releaseNames.has(label))
      throw Error(
        "Several folders resolve to " +
          label +
          ". Give chapters distinct numbers.",
      );
    releaseNames.add(label);
    const position = leaf.match(/^(\d{4})-/)?.[1];
    const sourcePage =
      "archive://local/" +
      bookId +
      "/" +
      (position ? "position-" + position + "/" : "") +
      encodeURIComponent(label);
    list.sort(
      (a, b) => natural.compare(a.name, b.name) || a.name.localeCompare(b.name),
    );
    for (const [index, entry] of list.entries()) {
      signal?.throwIfAborted();
      const bytes = await entryBytes(entry, MAX_IMAGE, crc32);
      const { mime, blob, size, sourceDigest } = await validatePage(
        bytes,
        pages.length + 1,
        signal,
      );
      pages.push({
        title: label + " Page " + (index + 1),
        artist,
        sourceDigest,
        notes: entry.name,
        sourcePage,
        imageUrl: sourcePage + "/" + encodeURIComponent(entry.name),
        host: "This device",
        tags: ["local"],
        order: pages.length,
        mime,
        blob,
        ...size,
      });
    }
  }
  const series = [...seriesNames][0] || seriesTitle(root);
  const title =
    series.toLowerCase() === "unsorted" ? "Unsorted (book)" : series;
  return { title, chapters: folders.length, pages };
}

// Parse, verify and decode all pages before making any persistent edits.
export async function importBookArchive(file: File, signal?: AbortSignal) {
  const book = await readBook(file, signal);
  const { saveLocalBook } = await import("./cabinet-store.ts");
  const { shelf, added } = await saveLocalBook(book.title, book.pages, signal);
  return {
    title: shelf.name,
    chapters: book.chapters,
    saved: added.length,
    skipped: book.pages.length - added.length,
  };
}
