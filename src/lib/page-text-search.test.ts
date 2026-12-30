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
