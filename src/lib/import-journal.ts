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

// The journal and cabinet form one editing session. Never reconnect an
// old tab to a new or deleted store using its previous in-memory snapshot.
const session = new AbortController();
export const storageSession = session.signal;

export class UpgradeRequired extends Error {}
export class NewerVersionRequired extends Error {
  constructor() {
    super("This library needs a newer Vitrine. Update the app before reloading this address in the same browser profile.");
  }
}

// An outdated session stays closed. Use a separate, short-lived connection
// only after the user elects to upgrade a disposable copy. Never create a
// missing cabinet or grant the old editor permission to write again.
export async function upgradeCopiedCabinet() {
  if (!(storageSession.reason instanceof UpgradeRequired)) throw Error("No upgrade pending.");
  // Startup stops at the cabinet prompt before it opens the journal. Pin
  // an existing journal for the upgrade. An absent journal must stay absent.
  const controller = new AbortController();
  let absent = false;
  const journal = await connectLibrary("vitrine-imports", (_db, tx) => {
    absent = true;
    tx.abort();
  }, controller).catch(error => {
    if (absent && error?.name === "AbortError") return;
    throw error;
  });
  try {
    if (journal) {
      const names = ["jobs", "quarantine"];
      const invalid = () => Error("Unrecognized import journal. Keep the original and check your backup.");
      if (journal.objectStoreNames.length !== 2 ||
          !names.every(name => journal.objectStoreNames.contains(name))) throw invalid();
      const tx = journal.transaction(names);
      for (const name of names) {
        const store = tx.objectStore(name);
        if (store.autoIncrement || store.keyPath !== (name === "jobs" ? "url" : "id")) throw invalid();
      }
    }
    const db = await connectLibrary("vitrine", () => {}, controller);
    db.close();
  } finally {
    journal?.close();
  }
}

export function openLibraryDatabase(
  name: "vitrine" | "vitrine-imports",
  initialize: (db: IDBDatabase) => void,
) {
  return connectLibrary(name, initialize, session);
}

function connectLibrary(
  name: "vitrine" | "vitrine-imports",
  initialize: (db: IDBDatabase, tx: IDBTransaction) => void,
  controller: AbortController,
): Promise<IDBDatabase> {
  const signal = controller.signal;
  const explicit = controller !== session;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // A v1 writer can Undo the pixels but discard the text of that
    // revision. Reserve a versioned marker without rewriting any pages.
    // The journal's format remains compatible with the previous release.
    const cabinet = name === "vitrine";
    const marker = "revision-text-v2";
    const validCabinet = (db: IDBDatabase, upgrade?: IDBTransaction) => {
      const required = ["shelves", "pieces"];
      const names = upgrade ? required : [...required, marker];
      if (db.objectStoreNames.length !== names.length ||
          !names.every(key => db.objectStoreNames.contains(key))) return false;
      const tx = upgrade ?? db.transaction(names, "readonly");
      return names.every(key => {
        const store = tx.objectStore(key);
        return !store.autoIncrement && store.keyPath === (key === marker ? null : "id");
      });
    };
    const request = indexedDB.open(name, cabinet ? 2 : 1);
    request.onblocked = () => {
      controller.abort(Error("The library upgrade is waiting. Let any saves finish. Close other Vitrine tabs, then reload."));
      reject(signal.reason);
    };
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (signal.aborted) return request.transaction!.abort();
      if (!event.oldVersion) initialize(db, request.transaction!);
      if (cabinet) {
        // Refuse an incomplete or experimental database. Creating missing
        // stores here would hide corruption behind an empty collection.
        const tx = request.transaction!;
        if (!validCabinet(db, tx)) {
          controller.abort(Error("Unrecognized library storage. Keep the original and check your backup."));
          tx.abort();
          return;
        }
        if (event.oldVersion === 1 && !explicit) {
          controller.abort(new UpgradeRequired("This copy needs a library upgrade."));
          tx.abort();
          return;
        }
        db.createObjectStore(marker);
      }
    };
    request.onerror = () => {
      if (request.error?.name === "VersionError")
        controller.abort(new NewerVersionRequired());
      reject(signal.reason ?? request.error);
    };
    request.onsuccess = () => {
      const db = request.result;
      if (!signal.aborted && cabinet && !validCabinet(db))
        controller.abort(Error("Unrecognized library version. Keep the original and check your backup."));
      if (signal.aborted) {
        db.close();
        reject(signal.reason);
        return;
      }
      // close() allows transactions already in progress to finish.
      signal.addEventListener("abort", () => db.close(), { once: true });
      db.onversionchange = db.onclose = () => {
        controller.abort(Error("Library storage changed. Close other Vitrine tabs, then reload before editing."));
      };
      resolve(db);
    };
  });
}

let database: Promise<IDBDatabase> | undefined;
function openJournal(): Promise<IDBDatabase> {
  if (storageSession.aborted) return Promise.reject(storageSession.reason);
  if (!database) {
    database = openLibraryDatabase("vitrine-imports", (db) => {
      db.createObjectStore("jobs", { keyPath: "url" });
      db.createObjectStore("quarantine", { keyPath: "id" });
    }).catch((err) => {
      database = undefined;
      throw err;
    });
  }
  return database;
}

// Check the journal version before mounting any preference writers.
export async function readyImportJournal() {
  await openJournal();
}

async function writeJournal(
  stores: string[],
  apply: (tx: IDBTransaction) => void,
  durability: IDBTransactionDurability = "default",
): Promise<void> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite", { durability });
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

// Restore spans two databases. The marker belongs only to the inserted row,
// never to application state or backups. A subsequent normal put supersedes it.
function withoutMarker<T extends object>(row: T & { _restoreId?: string; _heldRevision?: string }): T {
  const copy = { ...row };
  delete copy._restoreId;
  delete copy._heldRevision;
  return copy;
}

export async function readImportArchive(): Promise<ImportArchive> {
  const { jobs, quarantine } = await readJournalSnapshot();
  return { jobs, quarantine };
}

// The review UI needs a generation from the same transaction as each image.
// These tokens are local to a journal and must never be exported or replayed.
export async function readJournalSnapshot(): Promise<ImportArchive & {
  revisions: Map<string, string | undefined>;
}> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["jobs", "quarantine"], "readonly");
    const jobs = tx.objectStore("jobs").getAll();
    const held = tx.objectStore("quarantine").getAll();
    tx.oncomplete = () =>
      resolve({
        jobs: jobs.result.map(withoutMarker),
        quarantine: held.result.map(withoutMarker),
        revisions: new Map(held.result.map(page => [page.id, page._heldRevision])),
      });
    tx.onabort = () => reject(tx.error);
  });
}

export function saveJobs(jobs: ChapterJob[]) {
  return writeJournal(["jobs"], (tx) => {
    for (const job of jobs) tx.objectStore("jobs").put(withoutMarker(job));
  });
}
export async function holdPage(page: HeldPage) {
  const revision = crypto.randomUUID();
  await writeJournal(["quarantine"], (tx) => {
    tx.objectStore("quarantine").put({ ...withoutMarker(page), _heldRevision: revision });
  });
  return revision;
}

// Legacy rows have no revision. Every replacement and restore assigns a
// fresh one. Compare and delete inside the same IDB write transaction.
async function checkHeldPage(id: string, revision: string | undefined, release: boolean) {
  let changed = false;
  await writeJournal(["quarantine"], (tx) => {
    const held = tx.objectStore("quarantine");
    const request = held.get(id);
    request.onsuccess = () => {
      const row = request.result;
      if (!row || row._heldRevision !== revision) changed = true;
      else if (release) held.delete(id);
    };
  });
  if (changed) throw Error(release
    ? "The held page changed. Your restored copy was saved. Reload to review the latest hold."
    : "The held page changed. Reload before restoring it.");
}

export function confirmHeldPage(id: string, revision: string | undefined) {
  return checkHeldPage(id, revision, false);
}
export function releasePage(id: string, revision: string | undefined) {
  return checkHeldPage(id, revision, true);
}
export function replaceImportArchive({ jobs, quarantine }: ImportArchive) {
  return writeJournal(["jobs", "quarantine"], (tx) => {
    const plans = tx.objectStore("jobs");
    const held = tx.objectStore("quarantine");
    plans.clear();
    for (const job of jobs) plans.add(withoutMarker(job));
    // WebKit may retain every backing file after clear(). Queue individual
    // deletes before new holds, preserving atomic replacement across stores.
    const keys = held.getAllKeys();
    keys.onsuccess = () => {
      try {
        for (const key of keys.result) held.delete(key);
        for (const page of quarantine)
          held.add({ ...withoutMarker(page), _heldRevision: crypto.randomUUID() });
      } catch {
        tx.abort();
      }
    };
  });
}

/** Check both stores inside the write transaction. If the separate cabinet
 * commit fails, undo only our inserts, preserving intervening writes from
 * other tabs (including edits to a restored job or held page). */
export async function restoreEmptyJournal(
  { jobs, quarantine }: ImportArchive,
  restoreId: string = crypto.randomUUID(),
) {
  const stores = ["jobs", "quarantine"];
  let occupied = false;
  try {
    await writeJournal(stores, (tx) => {
      const plans = tx.objectStore("jobs");
      const held = tx.objectStore("quarantine");
      const jobCount = plans.count();
      const heldCount = held.count();
      heldCount.onsuccess = () => {
        if (jobCount.result || heldCount.result) {
          occupied = true;
          tx.abort();
          return;
        }
        try {
          for (const job of jobs) plans.add({ ...job, _restoreId: restoreId });
          for (const page of quarantine) held.add({ ...page, _restoreId: restoreId, _heldRevision: crypto.randomUUID() });
        } catch {
          tx.abort();
        }
      };
    }, "strict");
  } catch (error) {
    if (occupied) throw Error("Import journal changed. Restore requires an empty cabinet.");
    throw error;
  }

  return () => undoJournalRestore(restoreId);
}

export function undoJournalRestore(restoreId: string) {
  const stores = ["jobs", "quarantine"];
  return writeJournal(stores, (tx) => {
    for (const name of stores) {
      const request = tx.objectStore(name).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (cursor.value._restoreId === restoreId) cursor.delete();
        cursor.continue();
      };
    }
  }, "strict");
}
