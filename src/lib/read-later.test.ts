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

test("ambiguous active page IDs never pick the last edition or chapter", () => {
  const [first, second] = books;
  const [chapter] = first.chapters;
  const [page] = chapter.pieces;
  const duplicate = { ...chapter, key: "duplicate", label: "Duplicate" };
  const other = {
    ...second,
    chapters: [{ ...second.chapters[0], pieces: [{ ...page, shelfId: second.shelfId }] }],
  };
  const linked = { ...a, anchor: "old-join" };
  const alias = (id: string) => (id === linked.anchor ? a.anchor : id);
  for (const library of [
    [first, other],
    [other, first],
    [{ ...first, chapters: [chapter, duplicate] }],
    [{ ...first, chapters: [{ ...chapter, pieces: [page, page] }] }],
  ]) {
    const rows = readingListRows([linked, a], library, alias);
    assert.deepEqual(rows, [
      { entry: linked, current: undefined },
      { entry: a, current: undefined },
    ]);
  }
});

test("shelf migration keeps old entries unresolved until page, chapter and shelf agree", () => {
  const [first, second] = books;
  const [chapter] = first.chapters;
  const [page] = chapter.pieces;
  const id = (value: string) => value;
  for (const misplaced of [
    { ...chapter, shelfId: second.shelfId },
    { ...chapter, pieces: [{ ...page, shelfId: second.shelfId }] },
  ]) {
    assert.equal(
      readingListRows([a], [{ ...first, chapters: [misplaced] }], id)[0].current,
      undefined,
    );
  }
  const renamed = {
    ...first,
    name: "Restored edition",
    chapters: [{ ...chapter, key: "new", label: "Chapter 12.10" }],
  };
  const [restored] = readingListRows([a], [renamed], id);
  assert.equal(restored.entry, a);
  assert.equal(restored.current?.chapter, renamed.chapters[0]);
});

test("a chapter key shared by two candidates cannot be handed to the reader", () => {
  const [first] = books;
  const [chapter] = first.chapters;
  const other = { ...chapter, pieces: [{ ...chapter.pieces[0], id: "other" }] };
  const [row] = readingListRows([a], [{ ...first, chapters: [other, chapter] }], (id) => id);
  assert.equal(row.current, undefined);
});
