import assert from "node:assert/strict";
import test from "node:test";
import { KEY_GUIDE, matchKey, moveIndex, type KeyLike } from "./keys.ts";

const bare = (key: string, extra: Partial<KeyLike> = {}): KeyLike => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...extra,
});

test("the sheet lists only the keys that match a button", () => {
  assert.equal(KEY_GUIDE.length, 8);
});

test("arrows wrap on a row and rows step by the column count", () => {
  assert.equal(moveIndex(-1, 10, "next", 4, 12), 0);
  assert.equal(moveIndex(0, 10, "prev", 4, 12), 9);
  assert.equal(moveIndex(9, 10, "next", 4, 12), 0);
  assert.equal(moveIndex(1, 10, "down", 4, 12), 5);
  assert.equal(moveIndex(2, 10, "up", 4, 12), 0);
  assert.equal(moveIndex(0, 10, "last", 4, 12), 9);
  assert.equal(moveIndex(8, 10, "pageDown", 4, 3), 9);
});

test("letters and chords map without stealing alt", () => {
  assert.equal(matchKey(bare("d"))?.id, "next");
  assert.equal(matchKey(bare("ArrowLeft", { shiftKey: true }))?.id, "extendPrev");
  assert.equal(matchKey(bare("4"))?.shelf, 4);
  assert.equal(matchKey(bare("s", { ctrlKey: true, shiftKey: false }))?.id, "export");
  assert.equal(matchKey(bare("a", { metaKey: true, shiftKey: true }))?.id, "clearMarks");
  assert.equal(matchKey(bare("k", { altKey: true })), null);
  assert.equal(matchKey(bare("?"))?.id, "help");
});
