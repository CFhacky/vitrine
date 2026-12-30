import test from "node:test";
import assert from "node:assert/strict";
import { detectBalloons } from "./ocr-balloon.mjs";

function canvas() {
  const width = 400,
    height = 300,
    data = new Uint8ClampedArray(width * height * 4).fill(130);
  function rect(x, y, w, h, value) {
    for (let i = y; i < y + h; i++) data.fill(value, (i * width + x) * 4, (i * width + x + w) * 4);
  }
  return { width, height, data, rect };
}

test("Reject empty panels and invalid or oversized buffers", () => {
  const img = canvas();
  img.rect(12, 10, 200, 80, 255);
  assert.deepEqual(detectBalloons(img), []);
  assert.throws(() => detectBalloons({ ...img, width: 99999999 }));
  assert.throws(() => detectBalloons({ ...img, data: new Uint8Array() }));
});

test("Horizontal captions in opposite polarities preserve row order", () => {
  const img = canvas();
  for (const [x, y, paper, ink] of [
    [210, 10, 5, 255],
    [10, 16, 245, 15],
  ]) {
    img.rect(x, y, 150, 70, paper);
    for (let i = 0; i < 5; i++) img.rect(x + 25 + i * 19, y + 25, 7, 16, ink);
  }
  const hits = detectBalloons(img);
  assert.deepEqual(
    hits.map((hit) => hit.box),
    [
      [10, 16, 160, 86],
      [210, 10, 360, 80],
    ],
  );
  assert.deepEqual(
    hits.map((hit) => hit.negative),
    [false, true],
  );
  assert.ok(hits.every((hit) => !hit.vertical));
});

test("Order vertical lines from the right and avoid merging separate balloons", () => {
  const img = canvas();
  for (const x of [30, 234]) {
    img.rect(x, 35, 76, 200, 230);
    for (let i = 0; i < 5; i++) img.rect(x + 32, 64 + i * 24, 17, 11, 0);
  }
  const hits = detectBalloons(img);
  assert.deepEqual(
    hits.map((hit) => hit.box[0]),
    [234, 30],
  );
  assert.ok(hits.every((hit) => hit.vertical));
});
