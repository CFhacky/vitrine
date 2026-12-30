import { strict as assert } from "node:assert";
import test from "node:test";
import type { Piece } from "./cabinet-store.ts";
import { editPageLink, pageIndex, pageTargets, restoreTargets } from "./page-targets.ts";
import { auditCabinet } from "./cabinet-audit.ts";

function page(id: string, originals?: Piece["originals"]) {
  return {
    id,
    originals,
    title: id,
    shelfId: "s",
    artist: "",
    tags: [],
    notes: "",
    sourcePage: "",
    imageUrl: "",
    host: "",
    savedAt: 1,
    width: 1,
    height: 1,
    bytes: 1,
    mime: "image/png",
    order: 1,
    blob: new Blob(["x"]),
  };
}

test("undo and a second join keep independent annotation targets through a nested split", () => {
  const a = page("a"),
    b = page("b"),
    c = page("c");
  const first = page("first", [a, b]);
  const second = page("second", [{ ...restoreTargets(a, first), blob: a.blob }, b]);
  const outer = page("outer", [second, c]);
  const ids = pageTargets(outer).map((row) => row.id);
  assert.deepEqual(ids, ["outer", "second", "a", "first", "b", "c"]);
  for (const id of ids) assert.equal(pageIndex([outer])(id), "outer");
  const unwrapped = restoreTargets(second, outer);
  const split = restoreTargets(unwrapped.originals![0], unwrapped);
  const resolve = pageIndex([split, b, c]);
  assert.deepEqual(ids.map(resolve), ["a", "a", "a", "a", "b", "c"]);
  assert.equal(a.originals, undefined);
  assert.deepEqual(pageTargets(a), [{ id: "a", label: "Page" }]);
  assert.deepEqual(
    auditCabinet({
      shelves: [{ id: "s", name: "Book", createdAt: 1 }],
      pages: [split, b, c],
      jobs: [],
      held: [],
      bookmarks: ids,
    }),
    [],
  );
});

test("ambiguous join IDs never redirect a visible page or pick a winner by row order", () => {
  const a = { ...page("a"), joinedIds: ["old", "b"] };
  const b = { ...page("b"), joinedIds: ["old"] };
  for (const pages of [
    [a, b],
    [b, a],
  ]) {
    assert.equal(pageIndex(pages)("old"), "old");
    assert.equal(pageIndex(pages)("b"), "b");
    const issues = auditCabinet({
      shelves: [{ id: "s", name: "Book", createdAt: 1 }],
      pages,
      jobs: [],
      held: [],
      bookmarks: [],
    });
    assert.equal(issues.filter((issue) => issue.severity === "error").length, 2);
  }
});

test("manual links remain distinct from automatic aliases and survive a split", () => {
  const first = editPageLink(page("top"), "lost A", false);
  const bottom = page("bottom");
  const joined = editPageLink(page("joined", [first, bottom]), "lost B", false);
  assert.equal(pageIndex([joined])("lost A"), "joined");
  assert.equal(pageIndex([joined])("lost B"), "joined");
  for (const id of ["joined", "top", "bottom", "lost A", "lost B", " "]) {
    assert.throws(() => editPageLink(joined, id, false));
  }
  const split = restoreTargets(first, joined);
  assert.deepEqual(split.relinkedIds, ["lost A", "lost B"]);
  assert.throws(() => editPageLink(split, "joined", true));
  const unlinked = editPageLink(split, "lost A", true);
  assert.deepEqual(split.relinkedIds, ["lost A", "lost B"]);
  const resolve = pageIndex([unlinked, bottom]);
  assert.equal(resolve("lost A"), "lost A");
  assert.equal(resolve("lost B"), "top");
  assert.equal(resolve("joined"), "top");
  assert.equal(pageIndex([unlinked, joined])("lost B"), "lost B");
});
