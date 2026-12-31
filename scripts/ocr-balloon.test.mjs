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

test("Sparse rows of lit windows are not vertical text or horizontal captions", () => {
  const img = canvas();
  img.rect(15, 8, 48, 272, 30);
  img.rect(82, 8, 284, 54, 235);
  for (let i = 0; i < 5; i++) {
    img.rect(21, 24 + i * 51, 10, 16, 210);
    if (i % 2 === 0) img.rect(40, 24 + i * 51, 11, 16, 210);
    img.rect(102 + i * 52, 23, 17, 14, 40);
  }
  assert.deepEqual(detectBalloons(img), []);
});

test("Keep a large word space and tightly grouped words in widely spaced captions", () => {
  const img = canvas();
  for (const [row, starts] of [
    [10, [28, 188]],
    [110, [28, 132, 236]],
  ]) {
    img.rect(10, row, 360, 70, 240);
    for (const x of starts) {
      for (let i = 0; i < 4; i++) img.rect(x + i * 17, row + 26, 8, 16, 10);
    }
  }
  assert.deepEqual(
    detectBalloons(img).map((hit) => hit.box),
    [
      [10, 10, 370, 80],
      [10, 110, 370, 180],
    ],
  );
});

test("Keep widely spaced outlined letters, punctuation and vertical strokes", () => {
  const img = canvas();
  for (const y of [10, 100]) img.rect(12, y, 230, 76, 235);
  img.rect(274, 8, 85, 265, 30);
  for (let i = 0; i < 3; i++) {
    const x = 46 + i * 66;
    // Outlined letters, followed by three narrow exclamation points.
    img.rect(x, 34, 17, 24, 15);
    img.rect(x + 3, 37, 11, 18, 235);
    img.rect(x, 122, 5, 16, 15);
    img.rect(x, 142, 5, 5, 15);
    // A column of increasingly numerous horizontal strokes.
    for (let n = 0; n <= i; n++) img.rect(302, 42 + i * 73 + n * 9, 26, 3, 230);
  }
  assert.deepEqual(
    detectBalloons(img).map((hit) => hit.box),
    [
      [12, 10, 242, 86],
      [274, 8, 359, 273],
      [12, 100, 242, 176],
    ],
  );
});

test("Reject repeated solid bars and paired lights but preserve the same spacing with glyphs", () => {
  for (const letters of [false, true]) {
    const img = canvas();
    img.rect(10, 12, 252, 80, 245);
    img.rect(270, 15, 100, 260, 25);
    for (let i = 0; i < 8; i++) {
      const x = 28 + i * 28;
      img.rect(x, 38, 14, 21, 15);
      if (letters) img.rect(x + 4, 42, 6, 13, 245);
    }
    for (let i = 0; i < 4; i++) {
      const y = 40 + i * 56;
      for (const x of [293, 323]) {
        img.rect(x, y, 18, 18, 240);
        if (letters) img.rect(x + 4, y + 4, 10, 10, 25);
      }
    }
    assert.equal(detectBalloons(img).length, letters ? 2 : 0);
  }
});
