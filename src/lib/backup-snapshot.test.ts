import assert from "node:assert/strict";
import test from "node:test";
import { captureBackup } from "./backup-snapshot.ts";
import type { ChapterJob, readJournalSnapshot } from "./import-journal.ts";

type Snapshot = Awaited<ReturnType<typeof readJournalSnapshot>>;
const job: ChapterJob = {
  url: "https://example.org/a",
  label: "Chapter 1",
  shelfId: "unsorted",
  expected: ["page"],
  missing: [],
  state: "complete",
  reason: "",
};
const current = (): Snapshot => ({
  revisions: new Map([["held", "v1"]]),
  jobs: [structuredClone(job)],
  quarantine: [],
});

test("stable snapshots keep jobs and omit local journal generations", async () => {
  const result = await captureBackup(
    async () => "pages",
    undefined,
    async () => current(),
  );
  assert.deepEqual(result, { library: "pages", journal: { jobs: [job], quarantine: [] } });
});

for (const [name, edit] of Object.entries({
  release: (row: Snapshot) => row.revisions.delete("held"),
  replacement: (row: Snapshot) => row.revisions.set("held", "v2"),
  legacy: (row: Snapshot) => row.revisions.set("old", undefined),
  import: (row: Snapshot) => row.jobs[0].missing.push("page"),
})) {
  test("a concurrent " + name + " stops the export without blocking a fresh retry", async () => {
    const state = current();
    const read = async () => structuredClone(state);
    await assert.rejects(
      captureBackup(
        async () => {
          edit(state);
        },
        undefined,
        read,
      ),
      /Backup stopped because import records or held pages changed/,
    );
    assert.equal((await captureBackup(async () => "retry", undefined, read)).library, "retry");
  });
}

test("abort after the cabinet read prevents another journal read", async () => {
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(
    captureBackup(
      async () => controller.abort(),
      controller.signal,
      async () => {
        reads++;
        return current();
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(reads, 1);
});
