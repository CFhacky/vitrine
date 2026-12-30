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
