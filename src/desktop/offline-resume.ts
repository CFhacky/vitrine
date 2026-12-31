// Desktop host only. The bookmark is separate from the read-only catalog.
// A catalog restored on another drive needs a new explicit bookmark.
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  openSync,
  closeSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openOfflineBook } from "./offline-book.ts";

type Resume = { status: "none" | "unavailable" } | { status: "ready"; ordinal: number };

// The file format stays unchanged across catalog upgrades. Two windows
// can return to the same page through distinct atomic marker replacements.
// Compare file generations too, so a late paint cannot erase that revisit.
function markerState(value: string, file: BigIntStats) {
  return { value, device: file.dev, inode: file.ino, born: file.birthtimeNs };
}

type Marker = ReturnType<typeof markerState> | null | undefined;
function sameMarker(a: Marker, b: Marker) {
  if (!a || !b) return a === b;
  return a.value === b.value && a.device === b.device && a.inode === b.inode && a.born === b.born;
}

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

// Reserve an empty sidecar with SQLite's process-scoped writer lock. No
// tables, persisted journal or catalog writes. Leave the file in place so
// every writer locks the same inode, including after an abrupt process exit.
function publishUnderLock(lock: string, publish: () => void) {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(lock + suffix, { throwIfNoEntry: false })) throw Error("Invalid lock.");
  }
  if (!lstatSync(lock, { throwIfNoEntry: false })) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  function check() {
    const info = lstatSync(lock, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size !== 0n) throw Error("Invalid lock.");
    return info;
  }
  const initial = check();
  const db = new DatabaseSync(lock);
  try {
    // Fail immediately on contention. The caller retains the last read
    // for retry and compares the marker again after acquiring the lock.
    db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");
    const held = check();
    if (initial.dev !== held.dev || initial.ino !== held.ino) throw Error("Lock changed.");
    publish();
  } finally {
    db.close();
  }
}

export async function openResumableBook(
  directory: string,
  expectedFile?: Pick<BigIntStats, "dev" | "ino">,
) {
  const id = catalogId(directory);
  // The original volume can reconnect before the caller's next path check.
  // Bind the marker's own catalog identity to the transfer's first open.
  if (expectedFile && (id[0] !== String(expectedFile.dev) || id[1] !== String(expectedFile.ino)))
    throw Error("Catalog changed. Reopen the selected book before transferring.");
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
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!file) return null;
    if (!file.isFile() || file.size > 81n) throw Error("Invalid marker.");
    const value = readFileSync(path, "utf8");
    if (!/^[1-9][0-9]{0,15} [0-9a-f]{64}$/.test(value)) throw Error("Invalid marker.");
    return markerState(value, file);
  }
  // The previous position is normally the one we just published. Reuse
  // that ordinal in this pinned book, but always recheck its live revision.
  let position: { value: string; ordinal: number } | undefined;
  function resolveMarker(value: string) {
    const ordinal =
      position?.value === value
        ? position.ordinal
        : book.ordinalForRevision(Number.parseInt(value, 10));
    if (!ordinal || markerFor(ordinal) !== value) return null;
    if (position?.value !== value) position = { value, ordinal };
    return ordinal;
  }

  // Remember what this session observed. A second window may advance
  // progress while the first one is still decoding.
  let observed: Marker;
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
        if (!sameMarker(observed, saved)) {
          generation++;
          lastRead = undefined;
          observed = saved;
        }
        if (saved === null) return { status: "none" };
        const ordinal = resolveMarker(saved.value);
        if (ordinal) return { status: "ready", ordinal };
      } catch {
        // Corrupt or unavailable progress must not block manual reading.
      }
      return { status: "unavailable" };
    },
    // Host only. Do not add catalog identities to renderer messages.
    transferPosition() {
      const saved = this.resume();
      return saved.status === "ready" ? book.identity(saved.ordinal) : null;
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
      try {
        const marker = markerFor(ordinal);
        if (!marker) throw Error("Page unavailable.");
        const prior = currentMarker();
        if (prior?.value === marker) {
          observed = prior;
          position = { value: marker, ordinal };
          return;
        }
        // A well-formed marker can belong to another catalog or a newer
        // revision outside this snapshot. Keep manual reading read-only.
        if (!sameMarker(prior, observed) || (prior !== null && !resolveMarker(prior.value)))
          throw Error("Progress changed.");
        // Keep the created inode pinned through publication and cleanup.
        // A file moved into the staging path belongs to another writer.
        const fd = openSync(temp, "wx", 0o600);
        function ownsStage() {
          const file = fstatSync(fd, { bigint: true });
          const atPath = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
          return (
            atPath?.isFile() &&
            atPath.nlink === 1n &&
            file.dev === atPath.dev &&
            file.ino === atPath.ino
          );
        }
        let published = false;
        try {
          writeFileSync(fd, marker);
          fsyncSync(fd);
          publishUnderLock(path + ".lock", () => {
            if (
              markerFor(ordinal) !== marker ||
              !sameMarker(currentMarker(), prior) ||
              !ownsStage()
            )
              throw Error("Progress changed.");
            const before = fstatSync(fd, { bigint: true });
            renameSync(temp, path);
            // Windows NTFS tunneling can inherit a recently deleted file's CreationTime
            // onto the renamed marker. Capture the published stats while holding the lock.
            const pathStat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
            const replacement =
              pathStat?.isFile() && pathStat.dev === before.dev && pathStat.ino === before.ino
                ? markerState(marker, pathStat)
                : markerState(marker, fstatSync(fd, { bigint: true }));
            observed = replacement;
            position = { value: marker, ordinal };
            published = true;
          });
        } finally {
          try {
            if (!published && ownsStage()) unlinkSync(temp);
          } finally {
            closeSync(fd);
          }
        }
      } catch {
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
