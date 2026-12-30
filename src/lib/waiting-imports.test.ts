import test from "node:test";
import assert from "node:assert/strict";
import { editWaiting, enqueue, readWaiting, waitingEntries } from "./waiting-imports.ts";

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
  assert.throws(
    () =>
      readWaiting(
        '[{"url":"https://example.org/a","\\u0075rl":"https://example.org/b","from":"","to":""}]',
      ),
    { message: "Could not read the saved import queue." },
  );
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

test("restored duplicate requests keep their occurrence across reload and unrelated appends", () => {
  const a = { url: "https://example.org/chapter", from: "1", to: "2" };
  const selected = { ...a, selected: [a.url] };
  const saved = [a, selected, a];
  const entries = waitingEntries(saved);
  assert.equal(new Set(entries.map((entry) => entry.key)).size, 3);
  const restored = readWaiting(JSON.stringify(saved));
  assert.deepEqual(waitingEntries(restored), entries);
  const appended = { ...a, from: "3", to: "4" };
  const latest = enqueue(restored, appended);
  assert.deepEqual(editWaiting(latest, a, "first", entries[2].key), [a, a, selected, appended]);
  const removed = editWaiting(latest, a, "remove", entries[2].key);
  assert.deepEqual(removed, [a, selected, appended]);
  // Another tab's stale remove must not consume the remaining sibling.
  assert.equal(editWaiting(removed, a, "remove", entries[0].key), removed);
  assert.equal(enqueue(removed, a), removed);
});

test("restored extension fields stay attached even when a peer moves an equivalent request", () => {
  const job = { url: "https://example.org/chapter", from: "", to: "" };
  const left = { ...job, id: "left" };
  const right = { ...job, id: "right" };
  const restored = readWaiting(JSON.stringify([left, right]));
  const [first, second] = waitingEntries(restored);
  const latest = editWaiting(restored, right, "first", second.key);
  assert.deepEqual(latest, [right, left]);
  assert.deepEqual(editWaiting(latest, left, "remove", first.key), [right]);
});

test("recovery drill: reject repeated selections without rejecting distinct printed releases", () => {
  const url = "https://example.org/chapter-12.1";
  const other = "https://example.org/chapter-12.10";
  const job = { url, from: "", to: "", selected: [url, other] };
  assert.deepEqual(readWaiting(JSON.stringify([job])), [job]);
  for (const selected of [
    [url, url],
    [url, other, other],
  ]) {
    assert.throws(() => readWaiting(JSON.stringify([{ ...job, selected }])), {
      message: "Could not read the saved import queue.",
    });
  }
});
