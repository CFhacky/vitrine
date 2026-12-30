import { readJournalSnapshot, type ImportArchive } from "./import-journal.ts";

type Journal = Awaited<ReturnType<typeof readJournalSnapshot>>;

// The library and journal live in separate databases. Moving a held page
// commits its library row before releasing the hold. Reading only the library
// and then the journal could miss both copies. Compare the journal on both
// sides of the library transaction, retaining just IDs and generations from
// the first read. No generation tokens belong in a portable backup.
function stamp({ jobs, revisions }: Journal) {
  // Both arrays come from IndexedDB getAll() in primary-key order.
  return JSON.stringify([jobs, Array.from(revisions)]);
}

export async function captureBackup<T>(
  readLibrary: () => Promise<T>,
  signal?: AbortSignal,
  readJournal: () => Promise<Journal> = readJournalSnapshot,
): Promise<{ library: T; journal: ImportArchive }> {
  signal?.throwIfAborted();
  const before = stamp(await readJournal());
  signal?.throwIfAborted();
  const library = await readLibrary();
  signal?.throwIfAborted();
  const after = await readJournal();
  signal?.throwIfAborted();
  if (stamp(after) !== before)
    throw Error(
      "Backup stopped because import records or held pages changed. Wait for changes in all Vitrine tabs to finish, then try again. No file was downloaded.",
    );
  return { library, journal: { jobs: after.jobs, quarantine: after.quarantine } };
}

type Settings = {
  keys: readonly string[];
  storage: Pick<Storage, "key" | "length" | "getItem">;
  signal?: AbortSignal;
};

// The current tab's shelf list can be stale. Collect existing reader settings
// by prefix before the transactions, without reading unrelated storage values.
// Only compare and export the settings of shelves actually captured.
export async function captureWithPreferences<T extends { shelves: readonly { id: string }[] }>(
  readLibrary: () => Promise<T>,
  { keys, storage, signal }: Settings,
  readJournal: () => Promise<Journal> = readJournalSnapshot,
) {
  signal?.throwIfAborted();
  const prefix = "vitrine-reader:";
  const before = new Map(keys.map((key) => [key, storage.getItem(key)]));
  const count = storage.length;
  for (let index = 0; index < count; index++) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) before.set(key, storage.getItem(key));
  }
  // Equal endpoint values can conceal a change followed by a reset while
  // the library was read. Keep only affected key names until capture ends.
  const changed = new Set<string | null>();
  const onStorage = ({ storageArea, key }: StorageEvent) => {
    if (storageArea === storage && (key === null || before.has(key) || key.startsWith(prefix)))
      changed.add(key);
  };
  globalThis.window?.addEventListener("storage", onStorage);
  const { library, journal } = await captureBackup(readLibrary, signal, readJournal).finally(() =>
    globalThis.window?.removeEventListener("storage", onStorage),
  );
  signal?.throwIfAborted();
  const preferences: Record<string, string | null> = {};
  for (const key of [...keys, ...library.shelves.map((s) => prefix + s.id)]) {
    const saved = before.get(key) ?? null;
    if (changed.has(null) || changed.has(key) || saved !== storage.getItem(key))
      throw Error(
        "Backup stopped because settings or the import queue changed. Wait for edits to finish and try again.",
      );
    preferences[key] = saved;
  }
  return { library, journal, preferences };
}
