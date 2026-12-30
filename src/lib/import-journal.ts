import type { PieceInput } from "./cabinet-store.ts";

export type ChapterJob = {
  url: string;
  shelfId: string;
  label: string;
  expected: string[];
  missing: string[];
  state: "pending" | "incomplete" | "complete" | "unverified";
  reason: string;
};
export type HeldPage = {
  id: string;
  rowKey: string;
  reason: string;
  input: PieceInput;
};
export type ImportArchive = { jobs: ChapterJob[]; quarantine: HeldPage[] };

/** Network acknowledgements aren't durable writes. Reconcile the source inventory
 * against committed placements, including intentionally held pages. */
export function reconcileChapter(
  job: ChapterJob,
  accounted: ReadonlySet<string>,
): ChapterJob {
  const missing = job.expected.filter((url) => !accounted.has(url));
  if (!job.expected.length) {
    return {
      ...job,
      state: "unverified",
      missing,
      reason: "No source pages detected. Recheck the source.",
    };
  }
  if (!missing.length)
    return { ...job, state: "complete", missing, reason: "" };
  const positions = job.expected.flatMap((url, i) =>
    accounted.has(url) ? [] : [i + 1],
  );
  const preview =
    positions.slice(0, 8).join(", ") + (positions.length > 8 ? "…" : "");
  return {
    ...job,
    state: "incomplete",
    missing,
    reason: `${missing.length} of ${job.expected.length} missing (page ${preview})`,
  };
}

export function isCovered(job: ChapterJob, accounted: ReadonlySet<string>) {
  return (
    job.state === "complete" &&
    job.expected.length > 0 &&
    job.expected.every((url) => accounted.has(url))
  );
}

let database: Promise<IDBDatabase> | undefined;
function openJournal(): Promise<IDBDatabase> {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("vitrine-imports", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("jobs", { keyPath: "url" });
        request.result.createObjectStore("quarantine", { keyPath: "id" });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          database = undefined;
        };
        resolve(db);
      };
    }).catch((err) => {
      database = undefined;
      throw err;
    });
  }
  return database;
}

async function writeJournal(
  stores: string[],
  apply: (tx: IDBTransaction) => void,
): Promise<void> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    tx.onabort = () =>
      reject(tx.error ?? new Error("Import journal write aborted."));
    tx.oncomplete = () => resolve();
    try {
      apply(tx);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

export async function readImportArchive(): Promise<ImportArchive> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["jobs", "quarantine"], "readonly");
    const jobs = tx.objectStore("jobs").getAll();
    const held = tx.objectStore("quarantine").getAll();
    tx.oncomplete = () =>
      resolve({ jobs: jobs.result, quarantine: held.result });
    tx.onabort = () => reject(tx.error);
  });
}

export function saveJobs(jobs: ChapterJob[]) {
  return writeJournal(["jobs"], (tx) => {
    for (const job of jobs) tx.objectStore("jobs").put(job);
  });
}
export function holdPage(page: HeldPage) {
  return writeJournal(["quarantine"], (tx) => {
    tx.objectStore("quarantine").put(page);
  });
}
export function releasePage(id: string) {
  return writeJournal(["quarantine"], (tx) => {
    tx.objectStore("quarantine").delete(id);
  });
}
export function replaceImportArchive({ jobs, quarantine }: ImportArchive) {
  return writeJournal(["jobs", "quarantine"], (tx) => {
    const plans = tx.objectStore("jobs");
    const held = tx.objectStore("quarantine");
    plans.clear();
    held.clear();
    for (const job of jobs) plans.add(job);
    for (const page of quarantine) held.add(page);
  });
}
