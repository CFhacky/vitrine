import { readPart } from "./read-part.ts";
import {
  MAX_BOOK,
  MAX_ENTRIES,
  MAX_IMAGE,
  natural,
  picture,
  previewPage,
  readComicInfo,
  readImportData,
  validatePage,
  type BookPage,
} from "./book-import.ts";
import { chapterLabel, seriesTitle } from "./library.ts";
import { pageDigest } from "./page-digest.ts";
import type { Piece } from "./cabinet-store.ts";

export type FolderFile = Pick<File, "name" | "size" | "webkitRelativePath"> & {
  arrayBuffer(signal?: AbortSignal): Promise<ArrayBuffer>;
  archive?: boolean;
};

async function readBytes(file: FolderFile, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Catalog and ZIP entry adapters supply their own cancellable reader.
  const read = () => file instanceof Blob ? readPart(file, file, signal) : file.arrayBuffer(signal);
  const bytes = new Uint8Array(await readImportData(read, signal));
  signal?.throwIfAborted();
  if (bytes.length !== file.size) throw Error("File changed during import. Select it again.");
  return bytes;
}

// Previews decode the selected image but do not re-read its Blob to hash
// it. Only the later import can commit pages and needs the source digest.
export async function previewFolderPage(file: FolderFile, signal: AbortSignal) {
  if (!file.size || file.size > MAX_IMAGE) throw Error("Empty image or file over 32 MiB.");
  const page = await previewPage(await readBytes(file, signal));
  signal.throwIfAborted();
  return page.blob;
}

type ChapterPlan = {
  path: string;
  files: FolderFile[];
  label: string;
  artist: string;
  selected: boolean;
};
export type FolderPlan = {
  root: string;
  layout: "series" | "library";
  series: { title: string; chapters: ChapterPlan[] }[];
  ignored: number;
};

// Only explicit edits survive regrouping. Generated labels and ComicInfo
// credits still come from the new layout. Discard this cache with the picker.
export class FolderDrafts {
  private readonly labels = new Map<string, string>();
  private readonly titles = new Map<string, string>();

  private groupKey(series: FolderPlan["series"][number]) {
    // Include excluded chapters, so selecting one volume never transfers
    // the title of the whole collection to that volume.
    return JSON.stringify(series.chapters.map((chapter) => chapter.path).sort());
  }

  rememberTitle(series: FolderPlan["series"][number]) {
    this.titles.set(this.groupKey(series), series.title);
  }

  rememberLabel(chapter: ChapterPlan) {
    this.labels.set(chapter.path, chapter.label);
  }

  restore(plan: FolderPlan) {
    for (const series of plan.series) {
      series.title = this.titles.get(this.groupKey(series)) ?? series.title;
      for (const chapter of series.chapters) {
        chapter.label = this.labels.get(chapter.path) ?? chapter.label;
      }
    }
  }
}

function compare(a: string, b: string) {
  return natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export async function planFolder(
  files: FolderFile[],
  mode?: FolderPlan["layout"],
  signal?: AbortSignal,
  previous: FolderPlan | null = null,
): Promise<FolderPlan> {
  signal?.throwIfAborted();
  if (files.length > MAX_ENTRIES) throw Error("Select a smaller folder with at most 4,096 files.");
  const byFolder = new Map<string, FolderFile[]>();
  const info = new Map<string, FolderFile>();
  const seen = new Set<string>();
  let root = "",
    ignored = 0;
  for (const file of files) {
    const path = file.webkitRelativePath.normalize("NFC");
    const parts = path.split("/");
    if (
      parts.length < 2 ||
      parts.some((p) => !p || p === "." || p === ".." || /[\\:\0]/.test(p)) ||
      parts.at(-1) !== file.name.normalize("NFC")
    )
      throw Error("Can't read the folder structure. Choose a folder of images.");
    if (!root) root = parts[0];
    if (parts[0] !== root) throw Error("Choose one root folder at a time.");
    if (
      parts.some((p) => p.startsWith(".") || p === "__MACOSX") ||
      (!picture.test(file.name) && !/^comicinfo\.xml$/i.test(file.name))
    ) {
      ignored++;
      continue;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) throw Error("Duplicate path. Check for files with the same name.");
    seen.add(key);
    const dir = parts.slice(0, -1).join("/");
    if (!picture.test(path)) {
      if (file.size > 256 * 1024) throw Error("ComicInfo file exceeds 256 KiB.");
      info.set(dir, file);
      continue;
    }
    const group = byFolder.get(dir) ?? [];
    group.push(file);
    byFolder.set(dir, group);
  }
  if (!byFolder.size)
    throw Error(
      "No supported images. Choose a folder with JPEG, PNG, WebP, GIF, BMP or AVIF pages.",
    );
  // Regrouping can change series names and duplicate chapter labels.
  // The normalized directory path stays unique within the same picker.
  const excluded = new Set(
    previous?.series.flatMap(({ chapters }) =>
      chapters.filter((chapter) => !chapter.selected).map((chapter) => chapter.path),
    ),
  );
  const dirs = [...byFolder.keys()].sort(compare);
  const looksLibrary = dirs.every((dir) => {
    const parts = dir.split("/");
    return parts.length >= 3 && !/^(?:vol(?:ume)?|book|part)[._\s-]*\d/i.test(parts[1]);
  });
  const layout = mode ?? (looksLibrary ? "library" : "series");
  const groups = new Map<string, FolderPlan["series"][number]>();
  const metaCache = new Map<FolderFile, Promise<Awaited<ReturnType<typeof readComicInfo>>>>();
  for (const dir of dirs) {
    const parts = dir.split("/");
    const leaf = parts.at(-1)!;
    const seriesRoot =
      layout === "library" && parts.length > 1 ? parts.slice(0, 2).join("/") : root;
    const xml = info.get(dir) ?? info.get(seriesRoot);
    if (xml && !metaCache.has(xml))
      metaCache.set(
        xml,
        readBytes(xml, signal).then((bytes) => readComicInfo(bytes)),
      );
    const meta = xml ? await metaCache.get(xml) : undefined;
    signal?.throwIfAborted();
    const name = meta?.series || seriesTitle(seriesRoot.split("/").at(-1)!);
    const title = name.toLowerCase() === "unsorted" ? "Unsorted (book)" : name;
    const seriesKey = seriesRoot + "\n" + title;
    const group = groups.get(seriesKey) ?? { title, chapters: [] };
    const number = info.has(dir) ? meta?.number : "";
    const label =
      chapterLabel(leaf) ??
      (number ? chapterLabel("Chapter " + number) : null) ??
      (/^\d{1,5}(?:\.\d+)?$/.test(leaf) && dir !== seriesRoot ? "Chapter " + leaf : null) ??
      "Chapter " + (group.chapters.length + 1);
    const ordered = byFolder.get(dir)!.sort((a, b) => compare(a.name, b.name));
    group.chapters.push({
      path: dir,
      files: ordered,
      label,
      artist: meta?.artist ?? "",
      selected: !excluded.has(dir),
    });
    groups.set(seriesKey, group);
  }
  return {
    root,
    layout,
    series: [...groups.values()].sort((a, b) => compare(a.title, b.title)),
    ignored,
  };
}

// Only normalize an explicit preview label. Changing folder discovery or
// stored keys would give earlier imports a new identity on the next scan.
function selectedLabel(value: string) {
  const known = chapterLabel(value);
  if (known) return known;
  // Fullwidth and both Arabic digit ranges start at a multiple of 16.
  const text = value.trim().normalize("NFC")
    .replace(/[０-９٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
  const match = /^(?:第\s*(\d{1,5})\s*[話话章]|제\s*(\d{1,5})\s*화|الفصل\s+(\d{1,5}))$/u.exec(text);
  return match ? chapterLabel("Chapter " + (match[1] ?? match[2] ?? match[3])) : null;
}

export function folderSelection(plan: FolderPlan) {
  const titles = new Set<string>();
  let count = 0,
    bytes = 0,
    chapters = 0;
  for (const group of plan.series) {
    const active = group.chapters.filter((c) => c.selected);
    if (!active.length) continue;
    const name = group.title.trim().replace(/\s+/g, " ").toLowerCase();
    if (!name || name.length > 40 || name === "unsorted")
      throw Error("Enter a series name of 1–40 characters other than Unsorted.");
    if (titles.has(name)) throw Error("Use distinct series names or select one series.");
    titles.add(name);
    const labels = new Set<string>();
    for (const ch of active) {
      const label = selectedLabel(ch.label);
      if (!label || labels.has(label))
        throw Error(
          "Each selected chapter in a series needs a different label, such as Chapter 2 or Extra.",
        );
      labels.add(label);
      chapters++;
      for (const f of ch.files) {
        if (!Number.isSafeInteger(f.size) || f.size < 1 || f.size > MAX_IMAGE)
          throw Error("Empty image or file over 32 MiB at page " + (count + 1) + ".");
        bytes += f.size;
        count++;
      }
    }
  }
  if (!count) throw Error("Choose at least one chapter.");
  if (bytes > MAX_BOOK)
    throw Error("Select up to 256 MiB at a time. Deselect chapters to import in batches.");
  return { count, bytes, chapters };
}

type Prepared = { title: string; pages: BookPage[] };
type Progress = (done: number, total: number) => void;

// Browsers can retain the original file handle. Snapshot bytes instead,
// so future edits to a file on disk cannot alter the archived page.
export async function prepareFolder(plan: FolderPlan, signal?: AbortSignal, onProgress?: Progress) {
  signal?.throwIfAborted();
  const { count } = folderSelection(plan);
  let archiveKey: string | undefined;
  const books: Prepared[] = [];
  let done = 0;
  for (const group of plan.series) {
    const pages: BookPage[] = [];
    for (const ch of group.chapters) {
      if (!ch.selected) continue;
      const label = selectedLabel(ch.label)!;
      signal?.throwIfAborted();
      const archive = ch.files[0]?.archive;
      const position =
        archive &&
        ch.path
          .split("/")
          .at(-1)
          ?.match(/^(\d{4})-/)?.[1];
      const key = archive
        ? (archiveKey ??= "zip-" + (await pageDigest(new Blob([plan.root]))))
        : "folder-" + (await pageDigest(new Blob([ch.path])));
      const sourcePage =
        "archive://local/" +
        key +
        "/" +
        (position ? "position-" + position + "/" : "") +
        encodeURIComponent(label);
      for (const [index, file] of ch.files.entries()) {
        const { mime, blob, size, sourceDigest } = await validatePage(
          await readBytes(file, signal),
          done + 1,
          signal,
        );
        pages.push({
          title: label + " Page " + (index + 1),
          artist: ch.artist,
          notes: file.webkitRelativePath,
          imageUrl: sourcePage + "/" + encodeURIComponent(file.name.normalize("NFC")),
          sourcePage,
          host: "This device",
          sourceDigest,
          mime,
          blob,
          ...size,
          order: pages.length,
          tags: ["local", archive ? "archive" : "folder"],
        });
        onProgress?.(++done, count);
      }
    }
    if (pages.length) books.push({ title: group.title.trim().replace(/\s+/g, " "), pages });
  }
  signal?.throwIfAborted();
  return books;
}

// Duplicate imports leave existing IDs, bookmarks and annotations alone.
// Ambiguous updates need an explicit new edition name in the preview.
export function newPages(book: Prepared, existing: Piece[]) {
  const planned = new Map(book.pages.map((page) => [page.imageUrl, page]));
  const chapters = new Set(book.pages.map((page) => page.sourcePage));
  for (const piece of existing) {
    if (!chapters.has(piece.sourcePage)) continue;
    const incoming = planned.get(piece.imageUrl);
    if (
      !incoming ||
      incoming.sourceDigest !== piece.sourceDigest ||
      incoming.title !== piece.title ||
      // Selective ZIP identities use the outer filename and page basename.
      // Shared covers can match byte-for-byte across different editions.
      // Compare the path and credit as stored by addPiecesBatch before
      // appending any new pages to an existing chapter.
      (incoming.tags.includes("archive") &&
        (incoming.notes.trim().slice(0, 2000) !== piece.notes ||
          incoming.artist.trim().slice(0, 120) !== piece.artist)) ||
      piece.originals?.length
    )
      throw Error("This chapter has changed. Enter another series name to preserve both editions.");
    planned.delete(piece.imageUrl);
  }
  return [...planned.values()];
}

export async function saveFolder(books: Prepared[]) {
  const { ensureShelf, addPiecesBatch, getCabinetSnapshot, bootCabinet } =
    await import("./cabinet-store.ts");
  await bootCabinet();
  const snapshot = getCabinetSnapshot();
  if (snapshot.error) throw Error(snapshot.error);
  let skipped = 0;
  const pending = books.map((book) => {
    const shelf = snapshot.shelves.find((s) => s.name.toLowerCase() === book.title.toLowerCase());
    const pages = newPages(
      book,
      snapshot.pieces.filter((p) => p.shelfId === shelf?.id),
    );
    skipped += book.pages.length - pages.length;
    return { title: book.title, pages };
  });
  const inputs = [];
  for (const book of pending) {
    if (!book.pages.length) continue;
    const shelf = await ensureShelf(book.title);
    inputs.push(...book.pages.map((page) => ({ ...page, shelfId: shelf.id })));
  }
  const added = await addPiecesBatch(inputs);
  return {
    saved: added.length,
    skipped: skipped + inputs.length - added.length,
  };
}
