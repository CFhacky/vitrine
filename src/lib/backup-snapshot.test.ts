import assert from "node:assert/strict";
import test from "node:test";
import { captureBackup, captureWithPreferences } from "./backup-snapshot.ts";
import { validateBackupPreferences } from "./backup-preferences.ts";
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

const keys = ["vitrine-progress", "vitrine-covers", "vitrine-waiting-v1", "vitrine-notebook-v1"];
const library = { shelves: [{ id: "edition" }], pages: ["old"] };
const waiting = '[{"url":"https://example.org/book","from":"1","to":"3"}]';
function fixture() {
  const values = new Map([
    ["vitrine-progress", '{"bookmarks":["old"]}'],
    ["vitrine-covers", '{"edition":"old"}'],
    ["vitrine-reader:edition", '{"rtl":false}'],
    ["vitrine-waiting-v1", waiting],
  ]);
  const reads: string[] = [];
  const storage = {
    get length() {
      return values.size;
    },
    key: (i: number) => Array.from(values.keys())[i] ?? null,
    getItem(key: string) {
      reads.push(key);
      return values.get(key) ?? null;
    },
  };
  return { values, reads, settings: { keys, storage } };
}

for (const [key, next] of [
  ["vitrine-progress", '{"bookmarks":["new"]}'],
  ["vitrine-covers", '{"edition":"new"}'],
  ["vitrine-reader:edition", '{"rtl":true}'],
  ["vitrine-waiting-v1", null],
  ["vitrine-notebook-v1", "[]"],
] as const) {
  test("reject a mixed backup after a change to " + key + " and allow a stable retry", async () => {
    const { settings, values } = fixture();
    await assert.rejects(
      captureWithPreferences(
        async () => {
          if (next === null) values.delete(key);
          else values.set(key, next);
          return library;
        },
        settings,
        async () => current(),
      ),
      /settings or the import queue changed/,
    );
    const { preferences } = await captureWithPreferences(
      async () => library,
      settings,
      async () => current(),
    );
    assert.equal(preferences[key], next);
    validateBackupPreferences(preferences);
  });
}

test("ignore dropped shelves and unrelated keys, retaining exact legacy values and explicit resets", async () => {
  const { settings, reads, values } = fixture();
  const oldReader = '{ "rtl": false, "future": {"column": 1} }';
  values.set("vitrine-reader:edition", oldReader);
  values.set("vitrine-reader:gone", '{"trim":1}');
  values.set("vitrine-future", "private");
  values.set("unrelated", "private");
  const { preferences } = await captureWithPreferences(
    async () => {
      values.delete("vitrine-reader:gone");
      return { shelves: [...library.shelves, { id: "new" }] };
    },
    settings,
    async () => current(),
  );
  assert.deepEqual(preferences, {
    "vitrine-progress": '{"bookmarks":["old"]}',
    "vitrine-covers": '{"edition":"old"}',
    "vitrine-reader:edition": oldReader,
    "vitrine-reader:new": null,
    "vitrine-waiting-v1": waiting,
    "vitrine-notebook-v1": null,
  });
  validateBackupPreferences(preferences);
  assert.ok(!reads.includes("unrelated") && !reads.includes("vitrine-future"));
  assert.equal(values.get("vitrine-future"), "private");
});

test("new reader settings during the second journal read also stop capture", async () => {
  const { settings, values } = fixture();
  let n = 0;
  await assert.rejects(
    captureWithPreferences(
      async () => ({ shelves: [{ id: "private" }] }),
      settings,
      async () => {
        if (++n === 2) values.set("vitrine-reader:private", '{"rtl":false}');
        return current();
      },
    ),
    (e: Error) => e.message.includes("settings") && !e.message.includes("private"),
  );
});

test("cancellation before or during the library read stops subsequent preference reads", async () => {
  const { settings, reads } = fixture();
  const controller = new AbortController();
  const capture = (signal: AbortSignal) =>
    captureWithPreferences(
      async () => {
        controller.abort();
        return library;
      },
      { ...settings, signal },
      async () => current(),
    );
  await assert.rejects(capture(AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(reads, []);
  await assert.rejects(capture(controller.signal), { name: "AbortError" });
  assert.deepEqual(reads, [...keys, "vitrine-reader:edition"]);
});
