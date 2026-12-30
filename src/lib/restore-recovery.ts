import { backupKeys, preferenceChanges, validateBackupPreferences } from "./backup-preferences";
import { WAITING_KEY, readWaiting } from "./waiting-imports";
import type { CabinetCopy } from "./backup";
import { hasCabinetCommit, restoreEmptyCabinet, retireCabinetCommit } from "./cabinet-store";
import { readyImportJournal, restoreEmptyJournal, storageSession, undoJournalRestore } from "./import-journal";

// A sidecar keeps the original v1 stores readable by older builds. Save only
// the undo plan here, never a second copy of a potentially huge collection.
type Change = { key: string; before: string | null; after: string | null };
type Plan = { id: string; changes: Change[] };
const LOCK = "vitrine-restore";
const KEY = "pending";

// Firefox can report a rejected Web Locks callback as an uncaught page
// error even if the caller handles it. Preserve the failure for that caller
// and only throw it once the browser has released the lock.
export async function withStorageLock<T>(
  name: string,
  options: LockOptions,
  run: (lock: Lock | null) => Promise<T>,
) {
  const result = await navigator.locks.request(name, options, async (lock) => {
    try {
      return { ok: true as const, value: await run(lock) };
    } catch (error) {
      return { ok: false as const, error };
    }
  });
  if (!result.ok) throw result.error;
  return result.value;
}

async function planStore<T>(run: (db: IDBDatabase) => Promise<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(LOCK, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("plans");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

// Only app-authored recovery guidance may be shown at startup. Storage
// exceptions can include database paths and other private diagnostics.
export class RestoreRecoveryError extends Error {}

function checkedPlan(plan: Plan): Plan {
  const damaged = () => new RestoreRecoveryError("Unreadable restore checkpoint. No changes made.");
  if (!plan || typeof plan.id !== "string" || !plan.id.trim() || !Array.isArray(plan.changes))
    throw damaged();
  const intended = new Map<string, string | null>();
  for (const item of plan.changes) {
    if (!item || typeof item.key !== "string" ||
        !(backupKeys.includes(item.key) || /^vitrine-reader:[\s\S]+$/.test(item.key)) ||
        intended.has(item.key) ||
        (item.before !== null && typeof item.before !== "string"))
      throw damaged();
    intended.set(item.key, item.after);
  }
  // Only the incoming values passed preflight. A prior value can be damaged
  // or obsolete and must still be recoverable byte for byte on rollback.
  try {
    validateBackupPreferences(Object.fromEntries(intended));
  } catch {
    throw damaged();
  }
  return plan;
}

async function loadPlan(db: IDBDatabase): Promise<Plan | undefined> {
  const rows = await new Promise<Plan[]>((resolve, reject) => {
    const tx = db.transaction("plans");
    // get() cannot distinguish a missing key from a stored undefined.
    const read = tx.objectStore("plans").getAll(KEY);
    tx.oncomplete = () => resolve(read.result);
    tx.onabort = () => reject(tx.error);
  });
  return rows.length ? checkedPlan(rows[0]) : undefined;
}

function savePlan(db: IDBDatabase, plan?: Plan): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("plans", "readwrite", { durability: "strict" });
    tx.onabort = () => reject(tx.error ?? Error("Restore checkpoint failed."));
    tx.oncomplete = () => resolve();
    const store = tx.objectStore("plans");
    if (plan) store.put(plan, KEY);
    else store.delete(KEY);
  });
}

function applyPreferences(changes: Change[], undo: boolean) {
  // Each key changes atomically. Free space before growing larger entries.
  // Never erase an unrelated value just to make room for the backup.
  const size = (key: string, value: string | null) =>
    value === null ? 0 : key.length + value.length;
  const delta = ({ key, before, after }: Change) =>
    (size(key, after) - size(key, before)) * (undo ? -1 : 1);
  for (const { key, before, after } of [...changes].sort((a, b) => delta(a) - delta(b))) {
    if (localStorage.getItem(key) !== (undo ? after : before)) {
      if (undo) continue; // Another tab's change or an already-reverted entry.
      throw Error("Reading preferences changed in another tab. Restore cancelled.");
    }
    const value = undo ? before : after;
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (error) {
      // Chromium includes the full storage key (possibly a private shelf
      // name) in quota exceptions. Keep the type for the rollback handler.
      if (error instanceof DOMException && error.name === "QuotaExceededError")
        throw new DOMException("Storage quota exceeded while restoring settings. Free space and reload.", "QuotaExceededError");
      throw Error("Could not restore settings. Check browser storage permissions.");
    }
  }
}

async function recover(db: IDBDatabase) {
  const plan = await loadPlan(db);
  if (!plan) return "none" as const;
  if (!navigator.locks)
    throw new RestoreRecoveryError("Open this cabinet in a browser with Web Locks to finish restore recovery.");
  const committed = await hasCabinetCommit(plan.id);
  if (committed) {
    // Rollback opens the journal itself. A committed recovery must also
    // check that both stores are compatible before replaying preferences
    // or retiring the only checkpoint for a newer client.
    await readyImportJournal();
    storageSession.throwIfAborted();
    // Chromium can acknowledge localStorage changes before flushing them to
    // disk. A browser crash can leave the cabinet committed but preferences
    // still at their pre-restore values. Preserve any intervening tab edits.
    const stale = plan.changes.filter(change => localStorage.getItem(change.key) === change.before);
    applyPreferences(stale, false);
  } else {
    await undoJournalRestore(plan.id);
    storageSession.throwIfAborted();
    applyPreferences(plan.changes, true);
  }
  // Never retire the plan until all recovery steps have succeeded. Another
  // interruption during rollback simply repeats the ownership checks.
  await savePlan(db);
  if (committed) await retireCabinetCommit(plan.id).catch(() => {});
  return committed ? ("committed" as const) : ("rolled-back" as const);
}

export async function recoverInterruptedRestore() {
  // Opening another window may share the importer's lock. Only a pending
  // rollback needs exclusivity. Recheck after reacquiring it.
  if (!navigator.locks) return planStore(recover);
  const pending = await withStorageLock(LOCK, { mode: "shared" }, () => planStore(loadPlan));
  return pending ? withStorageLock(LOCK, {}, () => planStore(recover)) : "none" as const;
}

export async function withImportAccess<T>(task: () => Promise<T>, exclusive = false) {
  if (!navigator.locks) throw Error("Imports need a secure browser context with Web Locks.");
  return withStorageLock(LOCK, { mode: exclusive ? "exclusive" : "shared", ifAvailable: true }, async lock => {
    if (!lock) throw Error("Another tab is importing, restoring or clearing the cabinet. Try again shortly.");
    if (await planStore(loadPlan)) throw Error("Reload to finish an interrupted restore before importing.");
    storageSession.throwIfAborted();
    return task();
  });
}

export async function restoreCabinetCopy(copy: CabinetCopy, prefKeys: string[]) {
  if (!navigator.locks) throw Error("Restore needs a secure browser context with Web Locks.");
  await withStorageLock(LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) throw Error("Another tab is importing, restoring or checking the cabinet. Try again shortly.");
    await planStore(async (db) => {
      if (await loadPlan(db)) throw Error("Reload the cabinet to finish an interrupted restore.");
      storageSession.throwIfAborted();
      if (prefKeys.includes(WAITING_KEY) && readWaiting(localStorage.getItem(WAITING_KEY)).length)
        throw Error("Restore requires an empty import queue. Use a fresh browser profile.");
      const id = crypto.randomUUID();
      const changes = preferenceChanges(copy.preferences, prefKeys, localStorage);

      // Persist the rollback ID before the journal can commit. Arm the
      // preference rollback only after the journal passed its own preflight.
      await savePlan(db, { id, changes: [] });
      try {
        await restoreEmptyJournal(copy.journal, id);
        storageSession.throwIfAborted();
        if (changes.some((item) => localStorage.getItem(item.key) !== item.before)) {
          throw Error("Reading preferences changed in another tab. Restore cancelled.");
        }
        if (changes.length) await savePlan(db, { id, changes });
        storageSession.throwIfAborted();
        applyPreferences(changes, false);
        await restoreEmptyCabinet(copy.shelves, copy.pages, id);
      } catch (error) {
        storageSession.throwIfAborted();
        await recover(db);
        if (error instanceof DOMException && error.name === "QuotaExceededError") {
          throw Error("Restore rolled back. Free storage space or use a fresh browser profile, then retry with the same backup.", { cause: error });
        }
        throw error;
      }
      // A peer can invalidate this session while the commit notification
      // is pending. Leave the plan for a fresh tab to check against its receipt.
      storageSession.throwIfAborted();
      // A successful commit is final, even if cleanup fails. The caller
      // reloads, allowing startup to retry just the checkpoint removal.
      await savePlan(db)
        .then(() => retireCabinetCommit(id))
        .catch(() => {});
    });
  });
}
