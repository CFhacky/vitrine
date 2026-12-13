import assert from "node:assert/strict";
import test from "node:test";
import { descend, walkOrder } from "./crawl.ts";

test("descends next-first, then finishes that branch before its sibling", () => {
  const order = walkOrder({
    index: ["chapter-1", "chapter-2"],
    "chapter-1": ["chapter-1/next"],
    "chapter-1/next": [],
    "chapter-2": [],
  }, "index");
  assert.deepEqual(order, ["index", "chapter-1", "chapter-1/next", "chapter-2"]);
});

test("a breadth-first walk would have opened the sibling sooner", () => {
  const order = walkOrder({
    index: ["a", "b"],
    a: ["a/next"],
    "a/next": [],
    b: [],
  }, "index");
  assert.equal(order[2], "a/next");
  assert.notEqual(order[2], "b");
});

test("recursion stops at the depth limit", () => {
  assert.deepEqual(descend(4, ["deeper"], new Set(), 4), []);
  assert.equal(descend(3, ["deeper"], new Set(), 4)[0]?.depth, 4);
  const order = walkOrder({
    root: ["a"],
    a: ["b"],
    b: ["c"],
    c: ["d"],
    d: ["e"],
  }, "root", 2, 10);
  assert.deepEqual(order, ["root", "a", "b"]);
});

test("does not revisit a page already on the path", () => {
  const order = walkOrder({
    root: ["a"],
    a: ["root", "b"],
    b: ["a"],
  }, "root");
  assert.deepEqual(order, ["root", "a", "b"]);
});
