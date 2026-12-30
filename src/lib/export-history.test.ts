import { strict as assert } from "node:assert";
import test from "node:test";
import { addExport, EXPORT_HISTORY_KEY, EXPORT_LIMIT, readExports } from "./export-history.ts";
import { validateBackupPreferences } from "./backup-preferences.ts";

const entry = {
  time: 1,
  format: "CBZ",
  count: 15,
  title: "Local https://example.org/?key=private",
  outcome: "requested",
} as const;
test("export history keeps the most recent 50 outputs and excludes source links", () => {
  let saved: string | null = null;
  for (let i = 0; i < EXPORT_LIMIT + 5; i++) saved = addExport(saved, { ...entry, time: i });
  const parsed = readExports(saved);
  assert.equal(parsed.length, EXPORT_LIMIT);
  assert.equal(parsed[0].time, EXPORT_LIMIT + 4);
  assert.equal(parsed.at(-1)?.time, 5);
  assert.equal(parsed[0].title, "Local [source]");
  validateBackupPreferences({ [EXPORT_HISTORY_KEY]: saved });
  assert.deepEqual(readExports(null), []);
});
test("a backup cannot promote a CBZ request to a confirmed write or inject invalid history", () => {
  for (const invalid of [
    { outcome: "written" },
    { count: 0 },
    { time: "date" },
    { title: "" },
    { format: "Folder" },
    { path: "private" },
    { format: "other" },
  ]) {
    const raw = JSON.stringify([{ ...entry, ...invalid }]);
    assert.throws(() => addExport(raw, entry), /Invalid export history/);
    assert.throws(
      () => validateBackupPreferences({ [EXPORT_HISTORY_KEY]: raw }),
      /vitrine-export-history-v1/,
    );
  }
  for (const format of ["Folder", "ZIP64", "PDF"] as const) {
    const value = addExport(null, { ...entry, format, outcome: "written" });
    assert.equal(readExports(value)[0].outcome, "written");
  }
});
