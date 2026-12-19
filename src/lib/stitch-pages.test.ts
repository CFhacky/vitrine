import assert from "node:assert/strict";
import test from "node:test";
import { detectSplitPairs } from "./stitch-pages.ts";

test("detectSplitPairs catches Ch 126 sliced panels and ignores normal manga pages", () => {
  const sliced = [
    { width: 1400, height: 1500 },
    { width: 1400, height: 557 },
    { width: 1400, height: 1500 },
    { width: 1400, height: 557 },
  ];
  assert.deepEqual(detectSplitPairs(sliced), [
    [0, 1],
    [2, 3],
  ]);

  const normal = [
    { width: 1440, height: 2048 },
    { width: 1440, height: 2048 },
    { width: 2186, height: 1600 },
    { width: 1440, height: 2048 },
  ];
  assert.deepEqual(detectSplitPairs(normal), []);

  // Mismatched widths are never paired.
  assert.deepEqual(
    detectSplitPairs([
      { width: 1400, height: 1500 },
      { width: 1100, height: 550 },
    ]),
    [],
  );
});
