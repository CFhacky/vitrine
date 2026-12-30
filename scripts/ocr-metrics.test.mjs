import assert from "node:assert/strict";
import test from "node:test";
import { parseWords, score } from "./ocr-metrics.mjs";

const header =
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const row = "5\t1\t2\t1\t2\t1\t15\t20\t10\t12\t95.6\t船";

test("Tesseract coordinates use original image pixels", () => {
  assert.deepEqual(parseWords(header + "\r\n" + row), [
    { text: "船", box: [15, 20, 25, 32], line: "1.2.1.2", confidence: 95.6 },
  ]);
  assert.throws(() => parseWords("bad header"));
  assert.throws(() => parseWords(header + "\n" + row.replace("15", "-20")));
});

test("One detection cannot credit repeated labels. Prefer the right location", () => {
  const target = [
    { text: "Sea", box: [1, 1, 9, 9] },
    { text: "sea", box: [21, 1, 29, 9] },
  ];
  const result = score(target, [target[1]]);
  assert.equal(result.located, 1);
  assert.equal(result.exact, 1);
  assert.equal(result.cerPercent, 50);
  assert.equal(score(target, []).cerPercent, 100);
});

test("Japanese phrases combine native segments, including vertical lines", () => {
  const target = [{ text: "青空", box: [10, 5, 18, 22] }];
  const words = [
    { text: "青", box: [10, 5, 18, 12], line: 1 },
    { text: "空", box: [10, 14, 18, 22], line: 1 },
  ];
  assert.equal(score(target, words, true).located, 1);
  assert.equal(score(target, words.toReversed(), true).located, 0);
  assert.equal(score(target, words.toReversed(), true).errors, 2);
});

test("Accents matter. Spacing and Unicode normalization do not change CER", () => {
  const ref = [{ text: "Clé", box: [0, 0, 4, 8] }];
  const compare = (text) => score(ref, [{ text, box: [30, 20, 34, 28] }]);
  assert.equal(compare("cle").errors, 1);
  assert.equal(compare(" CLE\u0301 ").errors, 0);
  assert.equal(compare("clé").located, 0);
});
