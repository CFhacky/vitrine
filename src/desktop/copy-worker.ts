// One snapshot per host invocation. Only the desktop host supplies roots.
import { Worker, parentPort, workerData, isMainThread } from "node:worker_threads";
import { storageFailure } from "./storage-failure.ts";
import { openLocalLibrary } from "./local-library.ts";

type Result = {
  id: string;
  state: "saved" | "pending" | "removed";
  pages: number;
  blockedBy?: ReturnType<typeof storageFailure>;
};
type Task = { directory: string; source: string };

async function drain({ directory, source }: Task, signal: AbortSignal) {
  const catalog = await openLocalLibrary(directory, source, "resume");
  try {
    for (const row of catalog.pendingCopies()) {
      if (signal.aborted) break;
      const id = String(row.id);
      let result: Result;
      try {
        const pages = await catalog.resumeCopy(id, signal);
        result = { id, state: "saved", pages };
      } catch (error) {
        // Never retry a failed item in a tight loop. A competing worker
        // or explicit cancellation may already have removed it.
        const remains = catalog.hasPendingCopy(id);
        result = { id, state: remains ? "pending" : "removed", pages: 0 };
        const blockedBy = storageFailure(error);
        if (blockedBy) result.blockedBy = blockedBy;
      }
      parentPort!.postMessage(result);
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
    await drain(workerData, controller.signal);
  } finally {
    parentPort!.close();
  }
}

export function runQueuedCopies(task: Task, signal?: AbortSignal): Promise<Result[]> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./copy-worker.ts", import.meta.url), {
      workerData: { ...task, role: "vitrine-copy-worker" },
    });
    const results: Result[] = [];
    const stop = () => worker.postMessage("stop");
    signal?.addEventListener("abort", stop, { once: true });
    worker.on("message", (result: Result) => results.push(result));
    worker.once("error", reject);
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", stop);
      if (code !== 0) reject(Error("Copy worker stopped. Check pending jobs before retrying."));
      else if (signal?.aborted) reject(signal.reason);
      else resolve(results);
    });
  });
}
