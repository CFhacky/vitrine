import test from "node:test";
import assert from "node:assert/strict";
import { editWaiting, enqueue, readWaiting } from "./waiting-imports.ts";

test("waiting imports preserve separate ranges and suppress exact duplicates after reload", () => {
  const first = { url: "https://example.org/chapter-1", from: "1", to: "10" };
  const second = { ...first, from: "11", to: "20" };
  const restored = readWaiting(JSON.stringify(enqueue([first], second)));
  assert.deepEqual(enqueue(restored, first), [first, second]);
  assert.deepEqual(readWaiting(null), []);
});
test("reject malformed stored queue entries", () => {
  assert.throws(() => readWaiting('[{"url":null}]'));
  assert.throws(() => readWaiting("https://example.org/private?title=Café"), {
    message: "Could not read the saved import queue.",
  });
  assert.throws(() => enqueue([], { url: "", from: "", to: "" }));
});

test("recovery keeps only explicitly selected releases in source order", () => {
  const url = "https://example.org/chapter-12.10";
  const job = {
    url,
    from: "",
    to: "",
    selected: [url, "https://example.org/chapter-14"],
  };
  assert.deepEqual(readWaiting(JSON.stringify([job])), [job]);
  for (const selected of [
    [],
    [url, "invalid"],
    [url, null],
    Array(501).fill(url),
    ["https://example.org/chapter-1"],
  ])
    assert.throws(() => readWaiting(JSON.stringify([{ ...job, selected }])));
});

test("stale actions address the full selection, preserving new arrivals and edits", () => {
  const first = { url: "https://example.org/a", from: "", to: "" };
  const second = { ...first, selected: [first.url, "https://example.org/b"] };
  const arrival = { ...first, from: "12.10" };
  const latest = [arrival, first, second];
  const reordered = editWaiting(latest, structuredClone(second), "first");
  assert.deepEqual(reordered, [second, arrival, first]);
  const removed = editWaiting(reordered, first, "remove");
  assert.deepEqual(removed, [second, arrival]);
  assert.equal(editWaiting(removed, first, "first"), removed);
});
