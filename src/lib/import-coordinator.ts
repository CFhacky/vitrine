import { storageSession } from "./import-journal";
import { withImportAccess } from "./restore-recovery";
import { refreshForImport } from "./cabinet-store";
import {
  WAITING_KEY,
  readWaiting,
  editWaiting,
  enqueue,
  sameRequest,
  type WaitingImport,
} from "./waiting-imports";

const WORKER = "vitrine-import-worker";
const EDIT = "vitrine-queue-edit";
const HEAD = "vitrine-queue-head";

// EDIT serializes short read/modify/write operations. WORKER spans network
// and database work. HEAD protects the first v1 row. Closing a tab releases
// all three without a persisted lease or a clock to expire.
async function serial<T>(task: () => Promise<T>) {
  return await navigator.locks.request(EDIT, task);
}
function read() {
  return readWaiting(localStorage.getItem(WAITING_KEY));
}
function changed() {
  window.dispatchEvent(new Event(EDIT));
}
function write(rows: WaitingImport[]) {
  // An import may settle after a peer has invalidated its journal. Keep
  // both the interrupted range and the rest of the queue for the next tab.
  storageSession.throwIfAborted();
  const raw = JSON.stringify(rows);
  readWaiting(raw);
  localStorage.setItem(WAITING_KEY, raw);
  changed();
}
async function view() {
  const { held } = await navigator.locks.query();
  const rows = read();
  const pinned = held?.some((lock) => lock.name === HEAD) ?? false;
  return { active: pinned ? rows[0] : undefined, waiting: pinned ? rows.slice(1) : rows };
}

export function watchWaiting(
  update: (rows: WaitingImport[], active: boolean) => void,
  failed: () => void,
) {
  let live = true;
  let timer: number | undefined;
  const refresh = () => {
    if (!navigator.locks) return failed();
    void serial(view)
      .then(({ active, waiting }) => {
        if (!live) return;
        update(waiting, !!active);
        window.clearTimeout(timer);
        // A closed owner does not send another storage event.
        if (active) timer = window.setTimeout(refresh, 750);
      })
      .catch(() => {
        if (live) failed();
      });
  };
  const storage = (e: StorageEvent) => {
    if (e.key === WAITING_KEY || e.key === null) refresh();
  };
  window.addEventListener(EDIT, refresh);
  window.addEventListener("storage", storage);
  window.addEventListener("pageshow", refresh);
  window.addEventListener("focus", refresh);
  refresh();
  return () => {
    live = false;
    window.clearTimeout(timer);
    window.removeEventListener(EDIT, refresh);
    window.removeEventListener("storage", storage);
    window.removeEventListener("pageshow", refresh);
    window.removeEventListener("focus", refresh);
  };
}

export function changeWaiting(job: WaitingImport, action: "remove" | "first", key: string) {
  return withImportAccess(() =>
    serial(async () => {
      const { active, waiting } = await view();
      const next = editWaiting(waiting, job, action, key);
      if (next !== waiting) write(active ? [active, ...next] : next);
    }),
  );
}

export function runLocalImport<T>(task: () => Promise<T>) {
  return withImportAccess(() =>
    navigator.locks.request(WORKER, { ifAvailable: true }, async (lock) => {
      if (!lock) throw Error("Finish the active import before starting this one.");
      await refreshForImport();
      return task();
    }),
  );
}

export function clearWithQueue(task: () => Promise<void>) {
  return withImportAccess(async () => {
    await task();
    write([]);
  }, true);
}

type Outcome = "continue" | "stop" | "retain";

export function runWaiting(
  job: WaitingImport | undefined,
  perform: (job: WaitingImport) => Promise<Outcome>,
) {
  return withImportAccess(() =>
    navigator.locks.request(WORKER, { ifAvailable: true }, async (worker) => {
      if (!worker) {
        if (!job) return "busy";
        return serial(async () => {
          const rows = read();
          const next = enqueue(rows, job);
          if (next === rows) return "duplicate";
          write(next);
          return "queued";
        });
      }
      try {
        return await navigator.locks.request(HEAD, async () => {
          let drain = !job;
          let current: WaitingImport | undefined = await serial(async () => {
            const rows = read();
            if (!rows.length) drain = true;
            if (job) {
              const next = editWaiting(enqueue(rows, job), job, "first");
              write(next);
              return next[0];
            }
            changed();
            return rows[0];
          });
          if (current) await refreshForImport();
          while (current && !storageSession.aborted) {
            const outcome = await perform(current);
            if (outcome === "retain" || storageSession.aborted) break;
            const done: WaitingImport = current;
            current = await serial(async () => {
              const rows = read();
              if (!rows.length || !sameRequest(rows[0], done))
                throw Error("Import queue changed outside this tab. Check waiting imports.");
              const rest = rows.slice(1);
              write(rest);
              return drain && outcome === "continue" ? rest[0] : undefined;
            });
          }
          return "finished";
        });
      } finally {
        changed();
      }
    }),
  );
}
