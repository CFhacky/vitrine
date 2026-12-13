import assert from "node:assert/strict";
import test from "node:test";
import { chapterNumber, chapterQueue, isCreditInsert, isCreditPage } from "./library.ts";
import { extractPage } from "../server/extract.server.ts";

const START = "https://w11.record-of-ragnarok-manga.com/comic/record-of-ragnarok-chapter-15/";

test("one chapter address is the series from that chapter on, not a single page", () => {
  const follow = Array.from({ length: 20 }, (_, index) =>
    `https://w11.record-of-ragnarok-manga.com/comic/record-of-ragnarok-chapter-${index + 10}/`,
  );
  const menu = chapterQueue(START, follow);
  const fromHere = menu.filter((url) => {
    const number = chapterNumber(url);
    return number !== null && number >= 15;
  });
  assert.ok(menu.length > 1, "a chapter page with a menu is not one chapter");
  assert.equal(fromHere[0], START);
  assert.equal(chapterNumber(fromHere[1] ?? ""), 16);
  assert.equal(fromHere.at(-1), follow.at(-1));
});

test("credit inserts are dropped and story pages are kept", () => {
  assert.equal(isCreditPage(1951, 1105, "Chapter 15 image 42"), true, "donation banner");
  assert.equal(isCreditPage(1000, 1346, "Chapter 15 image 01"), true, "staff card");
  assert.equal(isCreditPage(985, 1400, "Chapter 1 image 01"), false, "story first page");
  assert.equal(isCreditPage(1427, 2048, "Chapter 15 image 02"), false, "story page");
  assert.equal(isCreditPage(1970, 1400, "Chapter 1 image 05"), false, "double-page spread");
  assert.equal(isCreditInsert(900, 1200, "Chapter 1 image 68", 0.96), true, "white promo");
  assert.equal(isCreditInsert(900, 1200, "Chapter 1 image 69", 0.92), true, "title card");
  assert.equal(isCreditInsert(1427, 2048, "Chapter 15 image 20", 0.1), false, "story page stays");
});

test("every numbered chapter image is kept, junk is not", () => {
  const html = `<html><body>
    <img lazyload src="https://cdn.example/p01.jpg" alt="Record Of Ragnarok, Chapter 15 image 01">
    <img lazyload src="https://cdn.example/p02.jpg" alt="Record Of Ragnarok, Chapter 15 image 02">
    <img src="https://cdn.example/ko-fi.png" alt="support">
    <img lazyload src="https://cdn.example/p42.jpg" alt="Record Of Ragnarok, Chapter 15 image 42">
    <option value="https://reads.example/comic/record-of-ragnarok-chapter-16/">16</option>
  </body></html>`;
  const page = extractPage(html, START);
  const numbered = page.images.filter((image) => /image \d+/.test(image.alt));
  assert.equal(numbered.length, 3);
  assert.equal(numbered.map((image) => image.alt).join("|"), [
    "Record Of Ragnarok, Chapter 15 image 01",
    "Record Of Ragnarok, Chapter 15 image 02",
    "Record Of Ragnarok, Chapter 15 image 42",
  ].join("|"));
  assert.equal(page.images.some((image) => image.url.includes("ko-fi")), false);
});
