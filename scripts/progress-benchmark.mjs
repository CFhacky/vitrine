// Run with node --experimental-strip-types scripts/progress-benchmark.mjs.
// Synthetic in-memory storage isolates serialization and merge cost from disk latency.
import assert from "node:assert/strict";
import { createProgressWriter } from "../src/lib/progress.ts";
const ids = Array.from({ length: 50000 }, (_, i) => "book-" + i);
const init = {
  page: {},
  history: [],
  seen: ids,
  exported: ids.slice(0, 25000),
  bookmarks: [],
  rtl: false,
  fit: "height",
};
let raw = JSON.stringify(init),
  p = init;
const writer = createProgressWriter(p, { getItem: () => raw, setItem: (_, v) => (raw = v) });
const ms = [];
for (let i = 0; i < 31; i++) {
  const id = "page-" + i;
  const t = performance.now();
  p = writer({ ...p, page: { chapter: id }, history: [id, ...p.history], seen: [...p.seen, id] });
  ms.push(performance.now() - t);
}
assert.equal(JSON.parse(raw).seen.length, 50031);
assert.equal(JSON.parse(raw).exported.length, 25000);
assert.equal(JSON.parse(raw).history[0], "page-30");
const sample = ms.slice(1).sort((a, b) => a - b);
console.log({
  len: raw.length,
  medianMs: (sample[14] + sample[15]) / 2,
  p95Ms: sample[28],
  last: JSON.parse(raw).history[0],
});
