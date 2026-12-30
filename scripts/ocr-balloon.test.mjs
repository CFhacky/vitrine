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

test("Window pairs and widely separated panes do not become words", () => {
  const image = canvas();
  // A lit pair on a dark sign and a tall strip of dark panes on light paper.
  image.rect(10, 10, 80, 60, 10);
  image.rect(23, 24, 16, 24, 225);
  image.rect(55, 24, 16, 24, 225);
  image.rect(110, 10, 70, 240, 235);
  for (let n = 0; n < 4; n++) image.rect(131, 30 + n * 54, 18, 17, 30);
  assert.deepEqual(detectBalloons(image), []);
});

test("Short lettering with counters survives in both reading directions", () => {
  const image = canvas();
  image.rect(10, 10, 95, 65, 240);
  image.rect(175, 10, 65, 95, 20);
  for (let n = 0; n < 2; n++) {
    image.rect(30 + n * 28, 30, 17, 24, 20);
    image.rect(34 + n * 28, 34, 9, 16, 240);
    image.rect(195, 30 + n * 28, 24, 17, 240);
    image.rect(199, 34 + n * 28, 16, 9, 20);
  }
  assert.deepEqual(detectBalloons(image).map((item) => item.vertical), [false, true]);
});
