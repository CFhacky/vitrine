import assert from "node:assert/strict";
import test from "node:test";
import { checkJoin, inspectSeam } from "./seam-review.ts";

function row(width: number, sample: (i: number) => number) {
  const data = new Uint8ClampedArray(width * 4);
  for (let i = 0; i < width; i++) {
    const value = sample(i);
    data.set([value, value, value, 255], i * 4);
  }
  return data;
}

test("48 synthetic edges distinguish continuity, sharp cuts and ambiguous blank margins", () => {
  for (let i = 0; i < 16; i++) {
    const width = 400 + 89 * i;
    const panel = (x: number) => (Math.floor(x / (13 + i)) % 2 ? 220 : 15);
    const upper = row(width, panel);
    const continuation = row(width, (x) => panel(x) + ((x + i) % 11) - 5);
    const discontinuity = row(width, (x) => 255 - panel(x));
    const solid = row(width, () => 17 * i);
    assert.equal(inspectSeam(upper, continuation).signal, "Similar edges");
    assert.equal(inspectSeam(upper, discontinuity).signal, "Colour break");
    assert.equal(inspectSeam(solid, solid).signal, "Inconclusive");
  }
});

test("review catches an isolated red channel discontinuity and rejects malformed rows", () => {
  assert.deepEqual(
    inspectSeam(
      new Uint8ClampedArray([10, 50, 255, 255]),
      new Uint8ClampedArray([130, 50, 255, 255]),
    ),
    { signal: "Colour break", mean: 120, abrupt: 100 },
  );
  for (const size of [0, 1, 4, 6])
    assert.throws(() => inspectSeam(new Uint8ClampedArray(size), new Uint8ClampedArray(8)));
});

test("reject misalignment and oversized output before allocating a stitch canvas", () => {
  const top = { width: 4000, height: 8000 };
  assert.doesNotThrow(() => checkJoin(top, { width: 3996, height: 4000 }));
  assert.throws(() => checkJoin(top, { width: 3995, height: 4000 }));
  assert.throws(() => checkJoin(top, { width: 4000, height: 4001 }));
  assert.throws(() => checkJoin({ width: 500, height: 10000 }, { width: 500, height: 6385 }));
});
