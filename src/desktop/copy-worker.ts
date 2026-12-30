// One snapshot per host invocation. Only the desktop host supplies roots.
import { lstatSync, realpathSync } from "node:fs";
import { Worker, parentPort, workerData, isMainThread } from "node:worker_threads";
import { checkCatalogPin, openLocalLibrary, pinCatalog, type CatalogPin } from "./local-library.ts";
import { storageFailure, throwSourceUnavailable } from "./storage-failure.ts";

type Result = {
  id: string;
  state: "saved" | "pending" | "removed";
  pages: number;
  blockedBy?: ReturnType<typeof storageFailure>;
};
type Task = {
  directory: string;
  source: string;
  sourcePin?: { root: string; dev: bigint; ino: bigint };
  pin?: CatalogPin;
  expectedIds?: readonly string[];
};

// Host-facing notifications contain counts and bounded status codes only.
// Report a save only after the object and catalog transactions finish.
export type CopyStatus = {
  job: number;
  jobs: number;
  state: "preparing" | Result["state"];
  pages: number;
  total: number;
  blockedBy?: Result["blockedBy"];
};
type Message = { status: CopyStatus; result?: Result };

async function drain(
  { directory, source, sourcePin, pin, expectedIds }: Task & { pin: CatalogPin },
  signal: AbortSignal,
  reporting: boolean,
  pollStop: () => void,
) {
  // Open only the pinned directory. The picker may be a junction, so
  // recheck its target after SQLite waits and immediately before commit.
  function checkSelection() {
    pollStop();
    if (!sourcePin || signal.aborted) return;
    try {
      if (realpathSync.native(source) === sourcePin.root) {
        const info = lstatSync(sourcePin.root, { bigint: true });
        if (info.isDirectory() && info.dev === sourcePin.dev && info.ino === sourcePin.ino) return;
      }
    } catch {
      // Keep picker paths out of worker diagnostics.
    }
    throwSourceUnavailable();
  }
  checkSelection();
  const catalog = await openLocalLibrary(directory, sourcePin?.root ?? source, "resume", sourcePin, pin);
  try {
    const snapshot = catalog.pendingCopies();
    // Check the full queue before staging even the first page. A host
    // may have inspected it before a cancellation and replacement.
    if (
      expectedIds !== undefined &&
      (!Array.isArray(expectedIds) ||
        expectedIds.length !== snapshot.length ||
        snapshot.some((row, index) => row.id !== expectedIds[index]))
    )
      throw Error("Copy queue changed. Check pending jobs before retrying.");
    for (const [index, row] of snapshot.entries()) {
      checkSelection();
      if (signal.aborted) break;
      const id = String(row.id);
      const counts = { job: index + 1, jobs: snapshot.length, total: Number(row.pages) };
      const progress = reporting
        ? (pages: number) => parentPort!.postMessage({
            status: { ...counts, state: "preparing", pages },
          } satisfies Message)
        : undefined;
      let result: Result;
      try {
        const pages = await catalog.resumeCopy(id, signal, progress, checkSelection);
        result = { id, state: "saved", pages };
      } catch (error) {
        // Never retry a failed item in a tight loop. A competing worker
        // or explicit cancellation may already have removed it.
        const remains = catalog.hasPendingCopy(id);
        result = { id, state: remains ? "pending" : "removed", pages: 0 };
        const blockedBy = storageFailure(error);
        if (blockedBy) result.blockedBy = blockedBy;
      }
      const status: CopyStatus = { ...counts, state: result.state, pages: result.pages };
      if (result.blockedBy) status.blockedBy = result.blockedBy;
      parentPort!.postMessage({ result, status } satisfies Message);
      // Leave the remaining jobs in their original order for the next run.
      if (result.blockedBy) break;
    }
  } finally {
    catalog.close();
  }
}

if (!isMainThread && workerData?.role === "vitrine-copy-worker") {
  const controller = new AbortController();
  parentPort!.once("message", () => controller.abort());
  try {
    // Synchronous SQLite lock waits can delay delivery of a stop message.
    await drain(workerData, controller.signal, workerData.reporting, () => {
      if (Atomics.load(workerData.stopFlag as Int32Array, 0)) controller.abort();
    });
  } finally {
    parentPort!.close();
  }
}

export function runQueuedCopies(
  task: Task,
  signal?: AbortSignal,
  notify?: (status: CopyStatus) => void | Promise<void>,
): Promise<Result[]> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const pin = task.pin ?? pinCatalog(task.directory);
    const stopFlag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new Worker(new URL("./copy-worker.ts", import.meta.url), {
      workerData: { ...task, pin, stopFlag, reporting: !!notify, role: "vitrine-copy-worker" },
    });
    const results: Result[] = [];
    const stop = () => {
      Atomics.store(stopFlag, 0, 1);
      worker.postMessage("stop");
    };
    signal?.addEventListener("abort", stop, { once: true });
    worker.on("message", ({ status, result }: Message) => {
      if (result) results.push(result);
      // Host notifications are best effort. A closed window or a rejected
      // OS permission must never undo or retry a completed copy.
      if (notify) void Promise.resolve().then(() => notify(status)).catch(() => {});
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", stop);
      if (code !== 0) reject(Error("Copy worker stopped. Check pending jobs before retrying."));
      else if (signal?.aborted) reject(signal.reason);
      else {
        try {
          checkCatalogPin(task.directory, pin);
          resolve(results);
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}
