import assert from "node:assert/strict";
import test from "node:test";
import { sequencePieces } from "./order.ts";

test("chapters stay intact and later chapters follow earlier ones", () => {
  const pieces = [
    { id: "a0", shelfId: "s", sourcePage: "chapter-1", order: 0, savedAt: 100 },
    { id: "b0", shelfId: "s", sourcePage: "chapter-2", order: 0, savedAt: 200 },
    { id: "a1", shelfId: "s", sourcePage: "chapter-1", order: 1, savedAt: 300 },
    { id: "b1", shelfId: "s", sourcePage: "chapter-2", order: 1, savedAt: 150 },
  ];
  const { pieces: next, changed } = sequencePieces(pieces);
  assert.equal(changed, true);
  const order = [...next].sort((a, b) => a.order - b.order).map((piece) => piece.id);
  assert.deepEqual(order, ["a0", "a1", "b0", "b1"]);
});

test("a single source is left alone when its order is already unique", () => {
  const pieces = [
    { id: "a", shelfId: "s", sourcePage: "one", order: 0, savedAt: 2 },
    { id: "b", shelfId: "s", sourcePage: "one", order: 1, savedAt: 1 },
  ];
  const { changed } = sequencePieces(pieces);
  assert.equal(changed, false);
});
