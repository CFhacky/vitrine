import { strict as assert } from "node:assert";
import test from "node:test";
import { buildLibrary, type LibraryPiece } from "./library.ts";
import {
  arcChapters,
  cleanMetadata,
  decodeSeriesRecords,
  emptyMetadata,
  editionIndex,
  filterSeries,
  saveSeriesRecord,
  type SeriesMetadata,
  type StoryArc,
} from "./series-metadata.ts";

const pages = ["12.1", "12.10", "13"].flatMap((release, n) =>
  [1, 2].map((page): LibraryPiece => ({
    id: release + "-" + page,
    shelfId: "s",
    title: "Chapter " + release + " image " + page,
    sourcePage: "https://example.org/comic/ash-chapter-" + release + "/",
    host: "example.org",
    savedAt: n * 100 + page,
    order: n * 100 + page,
    mime: "image/png",
    height: 220,
    width: 110,
  })),
);
const library = buildLibrary(
  pages,
  [{ id: "s", name: "Ash and Iron" }],
  new Set(),
  "unsorted",
);
const arc: StoryArc = {
  name: "First Snow",
  id: "a",
  chapters: library[0].chapters
    .filter((ch) => ch.label !== "Chapter 12.1")
    .map(({ key, label }) => ({ key, label })),
};
const profile: SeriesMetadata = {
  ...emptyMetadata(),
  alternateTitle: " Ashes ",
  author: "Garc\u00eda",
  artist: "Endo",
  notes: "tower",
  arcs: [arc],
  status: "Complete",
};
const info = cleanMetadata(profile, "History, #War, war");
test("Metadata is accent insensitive, supports typed fields and retains the full chapter", () => {
  const search = (q: string) =>
    filterSeries(library, { s: info }, q, new Set(["12.1-1"]));
  for (const q of [
    "author:Garcia",
    "artist:Endo",
    "title:ashes",
    "#war",
    "notes:tower",
    "status:Complete",
  ])
    assert.equal(search(q)[0].chapters.length, 3, q);
  assert.equal(search("artist:Garcia").length, 0);
  assert.deepEqual(
    search("arc:first snow")[0].chapters.map((ch) => ch.label),
    ["Chapter 12.10", "Chapter 13"],
  );
  assert.equal(search("image 1")[0].chapters[0].pieces.length, 2);
  assert.deepEqual(info.tags, ["History", "War"]);
  assert.equal(info.alternateTitle, "Ashes");
});

test("Arc membership remains precise after chapter removal and retains missing references", () => {
  const { available, missing } = arcChapters(arc, {
    ...library[0],
    chapters: library[0].chapters.slice(0, 2),
  });
  assert.deepEqual(
    available.map((ch) => ch.label),
    ["Chapter 12.10"],
  );
  assert.deepEqual(
    missing.map((ch) => ch.label),
    ["Chapter 13"],
  );
  assert.equal(arc.chapters.length, 2);
  assert.throws(
    () =>
      cleanMetadata(
        { ...info, arcs: [arc, { ...arc, id: "b", name: "FIRST SNOW" }] },
        "",
      ),
    /different name/,
  );
  assert.throws(
    () => cleanMetadata({ ...info, arcs: [{ ...arc, chapters: [] }] }, ""),
    /at least one/,
  );
});

test("Concurrent edits merge separate titles and reject overlapping writes and damaged data", () => {
  let raw: string | null = null;
  const storage = {
    getItem: () => raw,
    setItem: (_key: string, v: string) => {
      raw = v;
    },
  };
  saveSeriesRecord(storage, "s", undefined, info);
  saveSeriesRecord(storage, "other", undefined, emptyMetadata());
  saveSeriesRecord(storage, "s", info, { ...info, artist: "Updated" });
  assert.equal(decodeSeriesRecords(raw).s.artist, "Updated");
  assert.deepEqual(decodeSeriesRecords(raw).other, emptyMetadata());
  assert.throws(() => saveSeriesRecord(storage, "s", info, info), /elsewhere/);
  raw = '{"s":{"artist":"bad"}}';
  assert.throws(() => saveSeriesRecord(storage, "s", undefined, info));
  assert.equal(raw, '{"s":{"artist":"bad"}}');
});

test("Only explicit editions share a family. Search returns a complete matching edition.", () => {
  const books = ["s", "e", "another"].map((shelfId) => ({
    ...library[0],
    shelfId,
  }));
  const records = {
    e: cleanMetadata(
      { ...info, edition: "  Édition Color  ", editionOf: "s" },
      "",
    ),
  };
  const grouped = editionIndex(books, records);
  assert.deepEqual(
    grouped.primary.map((book) => book.shelfId),
    ["s", "another"],
  );
  assert.deepEqual(
    grouped.families.get("s")?.map((book) => book.shelfId),
    ["s", "e"],
  );
  assert.equal(grouped.linked.has("s"), true);
  assert.deepEqual(
    filterSeries(books, records, "edition:edition color", new Set()),
    [books[1]],
  );
  assert.equal(
    editionIndex(books.slice(1), records).families.get("s")?.length,
    1,
  );
});

test("Edition links reject cycles, chains and stale attempts to turn a primary into a child", () => {
  const linked = { ...info, editionOf: "s" };
  for (const invalid of [
    { s: linked },
    { s: { ...info, editionOf: "e" }, e: linked },
    { s: { ...info, editionOf: "other" }, e: linked },
    { s: { ...info, edition: 3 } },
  ])
    assert.throws(() => decodeSeriesRecords(JSON.stringify(invalid)));
  const raw = JSON.stringify({ e: linked });
  const storage = {
    getItem: () => raw,
    setItem: () => assert.fail("No write expected"),
  };
  assert.throws(
    () =>
      saveSeriesRecord(storage, "s", undefined, {
        ...info,
        editionOf: "other",
      }),
    /directly/,
  );
});

test("legacy arcs upgrade by exact placement and keep mismatched decimal labels unresolved", () => {
  const before = structuredClone(arc);
  const upgraded = arcChapters(arc, library[0]);
  assert.deepEqual(before, arc);
  assert.equal(upgraded.changes, 2);
  assert.deepEqual(
    upgraded.updated.map((row) => row.anchor),
    ["12.10-1", "13-1"],
  );
  const drift = {
    ...arc,
    chapters: [{ ...arc.chapters[0], label: "Chapter 12.1" }],
  };
  assert.deepEqual(arcChapters(drift, library[0]).missing, drift.chapters);
  const broken = {
    ...arc,
    chapters: [{ ...arc.chapters[0], referenceVersion: 2 }],
  };
  assert.throws(() =>
    decodeSeriesRecords(JSON.stringify({ s: { ...profile, arcs: [broken] } })),
  );
});

test("arc references follow the original page after parsing changes and never guess when an anchor is ambiguous", () => {
  const [original] = arcChapters(arc, library[0]).updated;
  const renamed = { ...original, key: "legacy-key", anchor: "old-join" };
  const old = { ...arc, chapters: [renamed] };
  const visible = (id: string) => (id === "old-join" ? "12.10-1" : id);
  const resolved = arcChapters(old, library[0], visible);
  assert.equal(resolved.changes, 1);
  assert.equal(resolved.updated[0].key, arc.chapters[0].key);
  assert.equal(resolved.updated[0].anchor, "old-join");
  assert.deepEqual(arcChapters(old, library[0]).missing, [renamed]);
  const search = filterSeries(
    library,
    { s: { ...info, arcs: [old] } },
    "arc:snow",
    new Set(),
    visible,
  );
  assert.equal(search[0].chapters[0].label, "Chapter 12.10");
  const duplicate = { ...arc, chapters: [renamed, original] };
  assert.deepEqual(
    arcChapters(duplicate, library[0], visible).missing,
    duplicate.chapters,
  );
  const repeated = {
    ...library[0],
    chapters: [
      ...library[0].chapters,
      { ...library[0].chapters[1], key: "other" },
    ],
  };
  assert.deepEqual(arcChapters(old, repeated, visible).missing, [renamed]);
});
