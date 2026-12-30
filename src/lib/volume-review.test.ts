import { strict as assert } from "node:assert";
import test from "node:test";
import type { StudioChapter } from "./studio.ts";
import { reviewVolume } from "./volume-review.ts";
import { pageDigest } from "./page-digest.ts";

const chapter = {
  label: "private-title",
  sourcePage: "https://example.org",
  pieces: ["secret-a", "secret-b", "secret-c", "secret-d"].map((id) => ({
    id,
    width: 200,
    height: 300,
  })),
} as StudioChapter;
const source = new Blob(["a"]);
const base = {
  chapters: [chapter],
  minimumPpi: 150,
  signal: new AbortController().signal,
  progress: () => {},
  original: () => ({ blob: source }),
  dimensions: async () => ({ width: 200, height: 300 }),
};

test("volume review separates changed bytes, exact repeats, missing and unreadable originals", async () => {
  const digest = await pageDigest(source);
  const counts: number[] = [];
  const report = await reviewVolume({
    ...base,
    original: (id) => {
      if (id === "secret-c") return { blob: null };
      if (id === "secret-d") return { blob: new Blob(["bad"]) };
      return { blob: source, digest: id === "secret-a" ? digest : "0".repeat(64) };
    },
    dimensions: async (blob) => {
      if (blob !== source) throw Error("private-data");
      return { width: 200, height: 300 };
    },
    progress: (n) => counts.push(n),
  });
  assert.deepEqual(counts, [1, 2, 3, 4]);
  assert.equal(report.flagged, 3);
  assert.equal(report.unverified, 2);
  assert.deepEqual(
    report.rows.map((r) => r.checksum),
    ["matched", "changed", "unchecked", "no baseline"],
  );
  assert.deepEqual(report.rows[1].issues, [
    "Original checksum changed.",
    "Same source bytes as page 1.",
  ]);
  assert.deepEqual(report.rows[2].issues, ["Original unavailable."]);
  assert.deepEqual(report.rows[3].issues, ["Could not decode the original."]);
  assert.doesNotMatch(JSON.stringify(report), /secret|example.org|private|[a-f0-9]{64}/);
});

test("cancelling a review stops reads before starting another source", async () => {
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(
    reviewVolume({
      ...base,
      signal: controller.signal,
      original: () => {
        reads++;
        return { blob: source };
      },
      progress: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
  assert.equal(reads, 1);
});

test("review flags dimension changes and excessive page sizes, keeping later pages", async () => {
  let count = 0;
  const report = await reviewVolume({
    ...base,
    dimensions: async () => (++count === 1 ? null : { width: 201, height: 300 }),
  });
  assert.equal(report.total, 4);
  assert.match(report.rows[0].issues[0], /48 megapixels/);
  assert.ok(report.rows[3].issues.includes("Recorded dimensions differ."));
});

test("review reports both members of a spread at one physical page and print resolution", async () => {
  const report = await reviewVolume({
    ...base,
    chapters: [{...chapter, spreads: [["secret-b", "secret-c", "rtl"]]}],
    pageOffset: 1,
    print: { paper: "Letter", orientation: "portrait", marginMm: 0 },
  });
  assert.deepEqual(report.rows.map(row => row.page), [2, 3, 3, 4]);
  assert.deepEqual(report.rows.map(row => row.side), [undefined, "right", "left", undefined]);
  assert.deepEqual(report.rows.map(row => row.ppi), [27, 47, 47, 27]);
});

test("review exports only binding settings and omits unrecognized private metadata", async () => {
  const binding = { side: "right", extraMm: 15, note: "private note" } as const;
  const report = await reviewVolume({
    ...base,
    print: { paper: "A5", orientation: "portrait", marginMm: 5, binding },
  });
  assert.deepEqual(report.binding, { side: "right", extraMm: 15 });
  assert.doesNotMatch(JSON.stringify(report), /private/);
});
