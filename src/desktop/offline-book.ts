// Desktop host only. The host chooses the catalog directory. Never expose
// filesystem paths, revision lookup or database handles to a web route.
import { createHash } from "node:crypto";
import { natural } from "../lib/book-import.ts";
import { imageDimensions, sniffImageMime } from "../lib/image-probe.ts";
import { openLocalLibrary } from "./local-library.ts";

function compare(a: string, b: string) {
  return natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

// Pin latest revisions once. Do not materialize a backup or silently replace
// a disconnected reference with an older copy. Folder boundaries and page
// ordinals survive a missing source. All public ordinals are one-based.
export async function openOfflineBook(directory: string) {
  const catalog = await openLocalLibrary(directory).catch((error: unknown) => {
    // A removed drive or missing directory can put its full path in the message.
    if (error instanceof Error && "path" in error)
      throw Error("Offline catalog unavailable. Check the managed library.");
    throw error;
  });
  try {
    const rows = catalog.list().map(({ name, revision, digest, mode }) => {
      if (
        typeof name !== "string" ||
        name
          .split("/")
          .some((part) => !part || part === "." || part === ".." || /[\\:\0]/.test(part)) ||
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        typeof digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(digest) ||
        (mode !== "copy" && mode !== "reference")
      )
        throw Error("Invalid offline catalog entry.");
      const split = name.lastIndexOf("/");
      return {
        folder: split === -1 ? "" : name.slice(0, split),
        file: name.slice(split + 1),
        revision,
        digest,
        mode,
      };
    });
    rows.sort((a, b) => compare(a.folder, b.folder) || compare(a.file, b.file));
    let chapter = 0,
      page = 0;
    const pages = rows.map((row, i) => {
      if (rows[i - 1]?.folder !== row.folder) {
        chapter++;
        page = 0;
      }
      return Object.freeze({ chapter, page: ++page, requiresSource: row.mode === "reference" });
    });
    let closed = false,
      busy = false;
    return {
      pages: Object.freeze(pages),
      // Host-only resume lookup against the pinned snapshot. Keep identity
      // out of the page metadata passed to the renderer.
      ordinalForRevision(revision: number) {
        return rows.findIndex((row) => row.revision === revision) + 1;
      },
      identity(ordinal: number) {
        const row = rows[ordinal - 1];
        if (!row || row.mode !== "copy") return null;
        // Reading a pinned revision remains valid after a replacement.
        // Only a current revision can produce a marker that will reopen.
        const name = row.folder ? row.folder + "/" + row.file : row.file;
        if (!catalog.isCurrentCopy(name, row.revision, row.digest)) return null;
        const digest = createHash("sha256")
          .update(JSON.stringify([row.folder, row.file, row.digest]))
          .digest("hex");
        return { revision: row.revision, digest };
      },
      async read(ordinal: number, signal?: AbortSignal) {
        signal?.throwIfAborted();
        if (closed) throw Error("Offline book closed.");
        if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > rows.length)
          throw Error("Unknown offline page.");
        const row = rows[ordinal - 1];
        if (row.mode === "reference") throw Error("Reconnect the source to read this page.");
        if (busy) throw Error("A page is already loading.");
        busy = true;
        try {
          const bytes = await catalog.read(row.revision, signal).catch(() => {
            signal?.throwIfAborted();
            // File system errors may contain private storage paths.
            throw Error("Offline page unavailable. Check the managed copy.");
          });
          signal?.throwIfAborted();
          if (closed) throw Error("Offline book closed.");
          const mime = sniffImageMime(bytes);
          // A legacy catalog can agree with the object's dimensions even
          // when it exceeds the desktop importer's pixel budget.
          const size = imageDimensions(bytes);
          if (!mime || !size || size.width * size.height > 48_000_000)
            throw Error("Offline page unavailable. Check the managed copy.");
          // read verifies the current catalog entry. Also bind the bytes to
          // this snapshot if the catalog was repaired during the session.
          if (createHash("sha256").update(bytes).digest("hex") !== row.digest)
            throw Error("Page changed. Reopen the offline book.");
          return { bytes, mime };
        } finally {
          busy = false;
        }
      },
      close() {
        if (!closed) catalog.close();
        closed = true;
      },
    };
  } catch (error) {
    catalog.close();
    throw error;
  }
}
