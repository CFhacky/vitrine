import assert from "node:assert/strict";
import test from "node:test";
import { buildLibrary } from "./library.ts";
import { readListProgress, readingListRows, readingSlot, saveReadingList } from "./read-later.ts";
import { PROGRESS_KEY, writeProgress } from "./progress.ts";
import { validateBackupPreferences } from "./backup-preferences.ts";

const books = buildLibrary(
  ["a", "b"].map((id) => ({
    id,
    shelfId: id,
    sourcePage: "https://example.org/chapter-1",
    title: "Page 1",
    host: "example.org",
    mime: "image/png",
    savedAt: 1,
    order: 1,
    width: 1,
    height: 1,
  })),
  ["a", "b"].map((id) => ({ id, name: id })),
  new Set(),
  "unsorted",
);
const [a, b] = books.map((book) => readingSlot(book, book.chapters[0]));

test("Reading list resolves by page, never by chapter label or shelf alone", () => {
  const linked = { ...a, anchor: "former" };
  const missing = { ...b, anchor: "missing" };
  const moved = { ...a, anchor: b.anchor };
  const rows = readingListRows([linked, a, missing, moved], books, (id) =>
    id === "former" ? a.anchor : id,
  );
  assert.equal(rows[0].current?.series.shelfId, "a");
  assert.deepEqual(
    rows.slice(1).map((row) => row.current),
    [undefined, undefined, undefined],
  );
  assert.equal(rows[2].entry, missing);
});

test("list writes preserve progress, reject stale edits and survive subsequent page turns", () => {
  let raw = JSON.stringify({ history: ["previous"] });
  const storage = {
    getItem: () => raw,
    setItem: (_key: string, value: string) => {
      raw = value;
    },
  };
  saveReadingList(storage, PROGRESS_KEY, [], [b, a]);
  assert.deepEqual(readListProgress(raw).history, ["previous"]);
  assert.throws(() => saveReadingList(storage, PROGRESS_KEY, [], [a]));
  writeProgress(
    {
      seen: ["page"],
      history: ["page"],
      bookmarks: [],
      page: {},
      exported: [],
      fit: "width",
      rtl: true,
    },
    storage,
  );
  assert.deepEqual(readListProgress(raw).readLater, [b, a]);
  validateBackupPreferences({ [PROGRESS_KEY]: raw });
  for (const invalid of [null, {}, [b, b], [{ ...a, anchor: "" }], [{ ...a, shelf: 1 }]]) {
    raw = JSON.stringify({ readLater: invalid });
    assert.throws(() => validateBackupPreferences({ [PROGRESS_KEY]: raw }));
    assert.throws(() => saveReadingList(storage, PROGRESS_KEY, [], [a]));
    assert.deepEqual(JSON.parse(raw), { readLater: invalid });
  }
});
