import test from "node:test";
import assert from "node:assert/strict";
import {
  isCovered,
  reconcileChapter,
  type ChapterJob,
} from "./import-journal.ts";

const baseline: ChapterJob = {
  url: "https://example.org/comic/1",
  shelfId: "ash",
  label: "Chapter 1",
  expected: ["1", "2", "3", "4", "5", "6"],
  missing: [],
  state: "pending",
  reason: "",
};

test("one failed page remains actionable after restart; retry targets only the gap", () => {
  const stored = new Set(["1", "2", "4", "5", "6"]);
  const recorded = structuredClone(reconcileChapter(baseline, stored));
  assert.equal(recorded.state, "incomplete");
  assert.deepEqual(recorded.missing, ["3"]);
  assert.match(recorded.reason, /page 3/);
  stored.add("3");
  assert.equal(isCovered(recorded, stored), false);
  const repaired = reconcileChapter(recorded, stored);
  assert.equal(isCovered(repaired, stored), true);
  stored.delete("6");
  assert.equal(isCovered(repaired, stored), false);
});

test("a truncated stream cannot manufacture completion", () => {
  const job = reconcileChapter(baseline, new Set(["2", "1", "1"]));
  assert.deepEqual(job.missing, ["3", "4", "5", "6"]);
});

test("empty inventory is never evidence of completion", () => {
  const job = reconcileChapter({ ...baseline, expected: [] }, new Set());
  assert.equal(job.state, "unverified");
  assert.equal(isCovered({ ...job, state: "complete" }, new Set()), false);
});

test("committed quarantined pages are accounted for without redownloading", () => {
  const saved = ["1", "2", "3", "4", "5"];
  const held = ["6"];
  assert.equal(
    reconcileChapter(baseline, new Set([...saved, ...held])).state,
    "complete",
  );
});
