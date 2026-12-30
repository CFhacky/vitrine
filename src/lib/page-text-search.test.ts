import { strict as assert } from "node:assert";
import { test } from "node:test";
import { indexPageText, pageMatcher } from "./page-text-search.ts";

const line = { text: " A  ﬁrst\nlook [1]. Look", x: 0, y: 0, w: 1, h: 0.1 };
const word = { text: "again", x: 0.2, y: 0.5, w: 0.3, h: 0.2 };
const pageText = { source: "pdf" as const, digest: "1".repeat(64), boxes: [line, word] };
const page = { sourceDigest: "1".repeat(64), pageText };

test("Page search excludes missing, stale and invalid text layers", () => {
  assert.equal(indexPageText({}), null);
  assert.equal(indexPageText({ pageText }), null);
  assert.equal(indexPageText({ ...page, sourceDigest: "updated" }), null);
  for (const bad of [{ w: 0 }, { h: -2 }, { x: NaN }, { y: 1 }, { x: -0.1 }, { text: " " }]) {
    assert.equal(
      indexPageText({ ...page, pageText: { ...pageText, boxes: [{ ...line, ...bad }] } }),
      null,
    );
  }
});

test("Page search treats punctuation literally and normalizes PDF spacing and ligatures", () => {
  const index = indexPageText(page)!;
  assert.equal(pageMatcher("   "), null);
  assert.equal(pageMatcher(".*")!(index), null);
  assert.equal(pageMatcher("First  LOOK [1].")!(index)?.match, "first look [1].");
  const find = pageMatcher("look")!;
  assert.equal(find(index)?.count, 2);
  assert.deepEqual(find(index)?.boxes, [line]);
});

test("A phrase across word boundaries highlights both regions", () => {
  const index = indexPageText({ ...page, pageText: { ...pageText, source: "ocr" } })!;
  assert.deepEqual(pageMatcher("look again")!(index), {
    before: "A first look [1]. ",
    match: "Look again",
    after: "",
    count: 1,
    boxes: [line, word],
  });
});

test("Unspaced Japanese and Chinese phrases span separate boxes without merging Latin words", () => {
  const boxes = ["東", "京に", "行く", "東京に行く", "東京 に行く", "page", "turn"].map((text) => ({
    ...word,
    text,
  }));
  for (const source of ["ocr", "pdf"] as const) {
    const index = indexPageText({ ...page, pageText: { ...pageText, source, boxes } })!;
    assert.deepEqual(pageMatcher("東京に行く")!(index), {
      before: "",
      match: "東 京に 行く",
      after: " 東京に行く 東京 に行く page turn",
      count: 3,
      boxes: boxes.slice(0, 5),
    });
    assert.equal(pageMatcher("pageturn")!(index), null);
    assert.equal(pageMatcher("東京 に行く")!(index)?.count, 1);
  }
});

test("Search context does not cut a supplementary character at either edge", () => {
  const text = "prefix𠮷" + "a".repeat(51) + "needle" + "b".repeat(51) + "𠮷suffix";
  const boxes = [{ ...word, text }];
  const index = indexPageText({ ...page, pageText: { ...pageText, boxes } })!;
  const hit = pageMatcher("needle")!(index)!;
  assert.equal(hit.before, "…𠮷" + "a".repeat(51));
  assert.equal(hit.after, "b".repeat(51) + "𠮷…");
});

test("Long unspaced searches retain source positions and exclude near misses", () => {
  const prefix = "東".repeat(255);
  const boxes = [
    { ...line, text: "No. 7" },
    { ...word, text: "東 ".repeat(255) + "西" },
  ];
  const index = indexPageText({ ...page, pageText: { ...pageText, boxes } })!;
  assert.equal(pageMatcher(prefix + "南")!(index), null);
  assert.deepEqual(pageMatcher(prefix + "西")!(index), {
    before: "No. 7 ",
    match: boxes[1].text,
    after: "",
    count: 1,
    boxes: [boxes[1]],
  });
});

test("Mixed script searches preserve literal Latin boundaries and normalized accents", () => {
  const boxes = ["第", "二", "章 Café [1].", "東京 12B"].map((text) => ({ ...line, text }));
  const index = indexPageText({ ...page, pageText: { ...pageText, boxes } })!;
  assert.deepEqual(pageMatcher("第二章 cafe\u0301 [1]. 東京 12b")!(index)?.boxes, boxes);
  assert.equal(pageMatcher("第二章Café")!(index), null);
  assert.equal(pageMatcher("東京12B")!(index), null);
});
