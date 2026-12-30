import { strict as assert } from "node:assert";
import test from "node:test";
import { buildLibrary, type LibraryPiece } from "./library.ts";
import {
  arcChapters,
  cleanMetadata,
  decodeSeriesRecords,
  emptyMetadata,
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
