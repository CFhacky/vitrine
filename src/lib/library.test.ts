import assert from "node:assert/strict";
import test from "node:test";
import { archivePath, buildLibrary, chapterGaps, chapterId, chapterNumber, chapterQueue, comicInfo, isCreditPage, seriesTitle, storedChapterId } from "./library.ts";

test("a chapter title becomes the series, and the number stays a number", () => {
  assert.equal(seriesTitle("Record of Ragnarok Chapter 10"), "Record of Ragnarok");
  assert.equal(chapterNumber("https://example.com/comic/record-of-ragnarok-chapter-10/", ""), 10);
  assert.equal(chapterNumber("https://example.com/2024/gallery", ""), null);
});

test("archive paths are folders and comicinfo names the series", () => {
  assert.equal(archivePath("Record of Ragnarok", "Chapter 010", "001.jpg"), "Record-of-Ragnarok/Chapter-010/001.jpg");
  const xml = comicInfo({ series: "Record & <R>", number: 10, title: "Ch", pageCount: 3, web: "https://example.com", pageWidth: 1, pageHeight: 2 });
  const amp = ["&", "amp;"].join("");
  const lt = ["&", "lt;"].join("");
  const gt = ["&", "gt;"].join("");
  assert.ok(xml.includes(`Record ${amp} ${lt}R${gt}`));
  assert.match(xml, /<Number>10<\/Number>/);
});

test("missing chapter numbers are the gaps", () => {
  assert.deepEqual(chapterGaps([1, 2, 4]), [3]);
  const series = buildLibrary(
    [
      { id: "a", shelfId: "s", title: "p", sourcePage: "https://ex/chapter-1", host: "ex", savedAt: Date.now(), order: 0, mime: "image/jpeg", width: 1, height: 1 },
      { id: "b", shelfId: "s", title: "p", sourcePage: "https://ex/chapter-3", host: "ex", savedAt: Date.now(), order: 1, mime: "image/jpeg", width: 1, height: 1 },
    ],
    [{ id: "s", name: "Record" }],
    new Set(["a"]),
    "unsorted",
  );
  assert.equal(series[0]?.gaps[0], 2);
  assert.equal(series[0]?.unread, 1);
});

test("the same chapter is one chapter, in page order, even when the address differs", () => {
  assert.equal(
    chapterId("https://ex/comic/record-of-ragnarok-chapter-10/"),
    chapterId("https://ex/comic/record-of-ragnarok-chapter-10"),
  );
  const series = buildLibrary(
    [
      { id: "b", shelfId: "s", title: "Record, Chapter 10 image 02", sourcePage: "https://ex/comic/record-of-ragnarok-chapter-10/", host: "ex", savedAt: 2, order: 0, mime: "image/jpeg", width: 1, height: 1 },
      { id: "a", shelfId: "s", title: "Record, Chapter 10 image 01", sourcePage: "https://ex/comic/record-of-ragnarok-chapter-10", host: "ex", savedAt: 1, order: 1, mime: "image/jpeg", width: 1, height: 1 },
      { id: "c", shelfId: "s", title: "Record, Chapter 11 image 01", sourcePage: "https://ex/comic/record-of-ragnarok-chapter-10/", host: "ex", savedAt: 3, order: 2, mime: "image/jpeg", width: 1, height: 1 },
    ],
    [{ id: "s", name: "Record" }],
    new Set(),
    "unsorted",
  );
  assert.deepEqual(series[0]?.chapters.map((chapter) => chapter.number), [10, 11]);
  assert.deepEqual(series[0]?.chapters[0]?.pieces.map((piece) => piece.id), ["a", "b"]);
  assert.equal(
    storedChapterId({ sourcePage: "https://ex/comic/record-of-ragnarok-chapter-10/", title: "Record, Chapter 11 image 01", host: "ex" }),
    chapterId("https://ex/comic/record-of-ragnarok-chapter-11/"),
  );
});

test("a donation banner and the opening staff card are credits, a spread is not", () => {
  assert.equal(isCreditPage(1951, 1105, "Chapter 10 image 48"), true);
  assert.equal(isCreditPage(1000, 1346, "Chapter 5 image 01"), true);
  assert.equal(isCreditPage(2048, 1491, "Chapter 5 image 18"), false);
  assert.equal(isCreditPage(1441, 2048, "Chapter 5 image 02"), false);
});

test("a chapter menu is read in chapter order, once", () => {
  assert.deepEqual(
    chapterQueue("https://ex/comic/record-chapter-10/", [
      "https://ex/comic/record-chapter-11/",
      "https://ex/comic/record-chapter-2",
      "https://ex/comic/record-chapter-2/",
      "https://ex/other-chapter-1/",
    ]),
    [
      "https://ex/comic/record-chapter-2",
      "https://ex/comic/record-chapter-10/",
      "https://ex/comic/record-chapter-11/",
    ],
  );
  assert.deepEqual(chapterQueue("https://ex/gallery", ["https://ex/gallery/plate"]), []);
});
