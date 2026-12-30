import type { openLocalLibrary } from "./local-library.ts";
import { encodeBackup, verifyTransfer, type CabinetCopy } from "../lib/backup.ts";
import { planFolder, prepareFolder } from "../lib/folder-import.ts";
import { MAX_ENTRIES, picture } from "../lib/book-import.ts";
import { randomUUID } from "node:crypto";

// Create a new, bounded transfer from the latest native rows. This is an
// import into a clean preview, not a copy of the native revision history.
// Reuse the folder importer for natural order, dimensions and image hashes.
export async function previewTransfer(
  catalog: Awaited<ReturnType<typeof openLocalLibrary>>,
  title: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  title = title.trim();
  if (
    !title ||
    title.startsWith(".") ||
    /[\\/:\0]/.test(title) ||
    title.length > 40 ||
    title.toLowerCase() === "unsorted"
  )
    throw Error("Choose a series name of 1–40 characters.");
  // Use the latest committed revision of each name at the start. A queued
  // copy can publish new revisions while we read these immutable objects.
  const rows = catalog.list();
  if (rows.length > MAX_ENTRIES) throw Error("Select at most 4,096 images for transfer.");
  const expected = new Map<string, string>();
  const plan = await planFolder(
    rows.map((row) => {
      const path = row.name;
      // A file named ComicInfo.xml would be consumed as metadata by the
      // folder importer, silently excluding an image from the transfer.
      if (typeof path !== "string" || !picture.test(path) || /[\uD800-\uDFFF]/u.test(path))
        throw Error("Select one series of supported images.");
      const webkitRelativePath = title + "/" + path;
      expected.set(webkitRelativePath, String(row.digest));
      return {
        name: path.split("/").at(-1)!,
        size: Number(row.bytes),
        webkitRelativePath,
        async arrayBuffer() {
          const verified = await catalog.read(Number(row.revision), signal);
          signal?.throwIfAborted();
          return Uint8Array.from(verified).buffer;
        },
      };
    }),
    "series",
    signal,
  );
  if (plan.ignored || plan.series.length !== 1)
    throw Error("Select one series of supported images.");
  plan.series[0].title = title;
  const [book] = await prepareFolder(plan, signal);
  // prepareFolder stores each original relative path in notes and hashes
  // the bytes in natural reading order, which can differ from SQLite order.
  if (
    book.pages.length !== rows.length ||
    book.pages.some((page) => !page.sourceDigest || expected.get(page.notes) !== page.sourceDigest)
  )
    throw Error("Catalog changed during transfer. Review the current library and retry.");
  const shelfId = randomUUID(),
    now = Date.now();
  const copy: CabinetCopy = {
    shelves: [
      { id: "unsorted", name: "Unsorted", createdAt: now },
      { id: shelfId, name: title, createdAt: now },
    ],
    pages: book.pages.map((page, order) => ({
      ...page,
      id: randomUUID(),
      shelfId,
      savedAt: now,
      order,
      bytes: page.blob.size,
    })),
    preferences: {},
    journal: { jobs: [], quarantine: [] },
  };
  signal?.throwIfAborted();
  const order = book.pages.map(({ notes }) => ({ notes, sourceDigest: expected.get(notes) }));
  const backup = await encodeBackup(copy, undefined, { signal });
  await verifyTransfer(backup, order, signal);
  signal?.throwIfAborted();
  return backup;
}
