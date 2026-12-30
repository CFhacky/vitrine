import assert from "node:assert/strict";
import test from "node:test";
import { galleryIndex } from "./gallery.ts";
import { buildLibrary } from "./library.ts";

function page(shelfId: string, chapter: number, number: number, savedAt = 1) {
  return {
    id: [shelfId, chapter, number].join("-"),
    shelfId,
    title: "Page " + number,
    sourcePage: "https://example.org/book/chapter-" + chapter,
    host: "example.org",
    savedAt,
    order: number,
    mime: "image/jpeg",
    width: 200,
    height: 300,
  };
}

const books = buildLibrary(
  [page("a", 1, 1), page("a", 1, 2), page("a", 3, 1), page("b", 1, 1), page("c", 1, 1, Date.now())],
  ["a", "b", "c"].map((id) => ({ id, name: id.toUpperCase() })),
  new Set(["a-1-1", "a-3-1", "b-1-1"]),
  "unsorted",
);

test("gallery collections count series once and preserve their full chapter lists", () => {
  const { entries } = galleryIndex(books, [], ["a-1-2", "a-3-1", "missing"], "title", {
    a: "b-1-1",
  });
  assert.deepEqual(
    entries.map(({ book }) => book.shelfId),
    ["a", "b", "c"],
  );
  assert.equal(entries[0].book.chapters.length, 2);
  assert.equal(entries[0].cover, "a-1-1");
  assert.deepEqual(entries[0].matches, {
    all: true,
    reading: true,
    bookmarked: true,
    gaps: true,
    unopened: false,
    read: false,
    today: false,
  });
  assert.ok(entries[1].matches.read);
  assert.ok(entries[2].matches.unopened && entries[2].matches.today);
});

test("history retains recency order across stale, repeated and shared chapter labels", () => {
  const history = ["missing", "b-1-1", "a-3-1", "a-1-2", "b-1-1"];
  const { entries, visits } = galleryIndex(books, history, [], "recent", { a: "a-3-1" });
  assert.deepEqual(
    entries.map(({ book }) => book.shelfId),
    ["b", "a", "c"],
  );
  assert.equal(entries[1].position, "Chapter 3 · p. 1");
  assert.equal(entries[1].cover, "a-3-1");
  assert.deepEqual(
    visits.map((row) => row.pageId),
    ["b-1-1", "a-3-1", "a-1-2"],
  );
  assert.equal(visits[2].page, 2);
  assert.equal(visits[2].total, 2);
  assert.notEqual(visits[0].chapterKey, visits[2].chapterKey);
  assert.deepEqual(history, ["missing", "b-1-1", "a-3-1", "a-1-2", "b-1-1"]);
});
