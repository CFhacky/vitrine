// Desktop host only. The bookmark is separate from the read-only catalog.
// A catalog restored on another drive needs a new explicit bookmark.
import { createHash, randomUUID } from "node:crypto";
import {
  openSync,
  closeSync,
  fsyncSync,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openOfflineBook } from "./offline-book.ts";

type Resume = { status: "none" | "unavailable" } | { status: "ready"; ordinal: number };

function catalogId(directory: string) {
  try {
    const info = lstatSync(join(directory, "catalog.sqlite"), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!info?.isFile()) throw Error("Offline catalog unavailable.");
    return [String(info.dev), String(info.ino)];
  } catch {
    throw Error("Offline catalog unavailable.");
  }
}

export async function openResumableBook(directory: string) {
  const id = catalogId(directory);
  const book = await openOfflineBook(directory);
  const path = join(directory, ".vitrine-resume-v1");
  let closed = false;
  let lastRead: { ordinal: number; signal?: AbortSignal } | undefined;
  let generation = 0;
  function markerFor(ordinal: number) {
    const page = book.identity(ordinal);
    if (!page) return null;
    return (
      page.revision +
      " " +
      createHash("sha256")
        .update(JSON.stringify([id, page.revision, page.digest]))
        .digest("hex")
    );
  }
  function currentMarker() {
    const current = catalogId(directory);
    if (current[0] !== id[0] || current[1] !== id[1]) throw Error("Catalog changed.");
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) return null;
    if (!file.isFile() || file.size > 81) throw Error("Invalid marker.");
    const value = readFileSync(path, "utf8");
    if (!/^[1-9][0-9]{0,15} [0-9a-f]{64}$/.test(value)) throw Error("Invalid marker.");
    return value;
  }

  // Remember what this session observed. A second window may advance
  // progress while the first one is still decoding.
  let observed: string | null | undefined;
  try {
    observed = currentMarker();
  } catch {
    /* Manual reading still works. */
  }
  return {
    pages: book.pages,
    resume(): Resume {
      if (closed) throw Error("Offline book closed.");
      try {
        const saved = currentMarker();
        // Refreshing progress from another window invalidates both a
        // pending decode and any unconfirmed paint from the old position.
        if (observed !== saved) {
          generation++;
          lastRead = undefined;
          observed = saved;
        }
        if (saved === null) return { status: "none" };
        const ordinal = book.ordinalForRevision(Number.parseInt(saved, 10));
        if (ordinal && markerFor(ordinal) === saved) return { status: "ready", ordinal };
      } catch {
        // Corrupt or unavailable progress must not block manual reading.
      }
      return { status: "unavailable" };
    },
    async read(ordinal: number, signal?: AbortSignal) {
      const turn = ++generation;
      lastRead = undefined;
      const result = await book.read(ordinal, signal);
      // A native read can finish before a slow decode. Keep the turn's
      // cancellation signal until paint confirmation or supersession.
      if (turn === generation && !closed) lastRead = { ordinal, signal };
      return result;
    },
    // The caller confirms a successful paint. Reads never move progress.
    remember(ordinal: number) {
      if (closed) throw Error("Offline book closed.");
      if (!lastRead || ordinal !== lastRead.ordinal || lastRead.signal?.aborted)
        throw Error("Read this page before saving progress.");
      const temp = path + "-" + randomUUID();
      let staged = false;
      try {
        const marker = markerFor(ordinal);
        if (!marker) throw Error("Page unavailable.");
        const prior = currentMarker();
        if (prior === marker) {
          observed = prior;
          return;
        }
        if (prior !== observed) throw Error("Progress changed.");
        const fd = openSync(temp, "wx", 0o600);
        staged = true;
        try {
          writeFileSync(fd, marker);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        if (markerFor(ordinal) !== marker || currentMarker() !== prior)
          throw Error("Progress changed.");
        renameSync(temp, path);
        observed = marker;
      } catch {
        try {
          if (staged) unlinkSync(temp);
        } catch {
          /* No staged marker to clean up. */
        }
        throw Error("Could not save offline reading progress.");
      }
    },
    close() {
      closed = true;
      lastRead = undefined;
      book.close();
    },
  };
}
