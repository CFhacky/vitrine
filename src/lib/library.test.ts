import assert from "node:assert/strict";
import test from "node:test";
import { groupArchivePages, pageFile, pdfPartName, parseRelease, chapterFolder, chapterLabel, chaptersInRange, newReleases, archivePath, buildLibrary, chapterGaps, chapterId, chapterNumber, chapterQueue, comicInfo, isCreditPage, seriesTitle, storedChapterId } from "./library.ts";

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


const url = (token: string) => "https://example.org/comic/ash-chapter-" + token + "/";
const special = "https://example.org/comic/ash-special-2026/";

test("short menus preserve next releases, while a lone chapter has no confirmed menu", () => {
  assert.deepEqual(chapterQueue(url("12"), [url("13")]), [url("12"), url("13")]);
  assert.deepEqual(chapterQueue(url("12"), [url("12")]), []);
  const sequence = ["0","11","12","12.5","13"].map(url);
  const menu = chapterQueue(url("11"), [special, ...sequence.slice().reverse()]);
  assert.deepEqual(menu,[...sequence, special]);
  assert.deepEqual(chaptersInRange(menu, 0, 0), [url("0")]);
  assert.deepEqual(chaptersInRange(menu, 12.5, 13), [url("12.5"),url("13")]);
  assert.deepEqual(chapterGaps([0, 2, 2.5, 4]), [1,3]);
});

test("preserve release spelling through import, library, updates and archive filenames", () => {
  const urls = [...["0", "12", "12A", "12B", "12.1", "12.10", "12.5", "13"].map(url), special];
  const pieces = urls.map((sourcePage, i) => ({
    id:String(i), sourcePage, title:i === 6 ? "Chapter 12 page 1" : "Page 1",
    host:"example.org", shelfId:"s", order:0, savedAt:10-i, mime:"image/png", width:1, height:1,
  }));
  const chapters = buildLibrary(pieces,[{id:"s",name:"Ash"}],new Set(),"unsorted")[0]!.chapters;
  assert.deepEqual(chapters.map(ch=>ch.label),["Chapter 0","Chapter 12","Chapter 12A","Chapter 12B","Chapter 12.1","Chapter 12.10","Chapter 12.5","Chapter 13","Special 2026"]);
  assert.equal(new Set(chapters.map(ch=>chapterFolder(ch.number, ch.label))).size, urls.length);
  assert.equal(chapterFolder(12.1, "Chapter 12.10"), "Chapter 012.10");
  assert.equal(chapterLabel(url("12-extra")), "Chapter 12 Extra");
  assert.equal(seriesTitle("Ash - Special 2026"), "Ash");
  assert.equal(chapterId(url("12-a")), chapterId(url("12A")));
  assert.equal(storedChapterId({ sourcePage: url("12.10"), title: "Chapter 12.1 page 1", host: "example.org" }), chapterId(url("12.10")));
  assert.deepEqual(chapterQueue("https://ex/chapter-12", ["https://ex/chapter-13","https://other/chapter-14"]),["https://ex/chapter-12","https://ex/chapter-13"]);
  assert.deepEqual(newReleases(urls,chapters), []);
  assert.deepEqual(newReleases(urls,chapters.filter(ch=>ch.number !== 12.5)),[url("12.5")]);
});

test("archive paths retain non-Latin titles and normalize dot and device segments", () => {
  assert.equal(archivePath("\u82b1\u706b", "Chapter 010", "001.jpg"), "\u82b1\u706b/Chapter-010/001.jpg");
  assert.equal(archivePath("..", "CON", "001.jpg"), "item/_CON/001.jpg");
});

test("a long series directory leaves room for a PDF extension on UTF-8 volumes", () => {
  const name = archivePath("𠮷".repeat(64), "Chapter 010", "001.png").split("/")[0];
  assert.equal(name, "𠮷".repeat(62));
  assert.ok(Buffer.byteLength(name + ".pdf") <= 255);
  assert.equal(archivePath("墨".repeat(64), "A", "1.png").split("/")[0], "墨".repeat(64));
});

test("range controls distinguish printed releases and reject malformed boundaries", () => {
  const menu = ["prologue","chapter-12.1","chapter-12.10","chapter-12B","extra-2"].map(x=>"https://example.org/ash/"+x+"/");
  for (const [index,value] of ["Prologue","012.1","12.10","12b","Extra 2"].entries()) {
    const token = parseRelease(value);
    assert.deepEqual(chaptersInRange(menu,token,token),[menu[index]]);
  }
  assert.equal(parseRelease("  "), null);
  assert.throws(()=>chaptersInRange(menu, "12.10","12.1"), /before/);
  for (const value of ["-1","2e3","13..3","1.2.3","extra words"]) assert.throws(()=>parseRelease(value));
});

test("numbered prologues precede the first regular release",()=>{
  const urls = ["prologue-1","prologue-2","chapter-1","chapter-2"].map(x=>"https://example.org/ash/"+x+"/");
  assert.deepEqual(chaptersInRange(chapterQueue(urls[0],urls.slice().reverse()),parseRelease("Prologue 1"),"2"),urls);
});

test("reusing parsed sources preserves each page's host and title correction", () => {
  const row = {
    shelfId: "s", title: "Chapter 12 image 1", sourcePage: "", host: "a.test",
    savedAt: 1, order: 0, mime: "image/jpeg", width: 1, height: 1,
  };
  const sourcePage = "https://a.test/series/name-chapter-12.10/";
  const pages = [
    { ...row, id: "a" },
    { ...row, id: "b", host: "b.test" },
    { ...row, id: "c", sourcePage },
    { ...row, id: "d", sourcePage, title: "Chapter 13 image 1" },
  ];
  const [series] = buildLibrary(pages, [{ id: "s", name: "Series" }], new Set(), "unsorted");
  assert.equal(series?.chapters.length, 4);
  for (const page of pages) {
    const chapter = series?.chapters.find(item => item.pieces.some(p => p.id === page.id));
    assert.equal(chapter?.track, storedChapterId(page));
  }
});

test("archive sorting keeps long chapters in reading order without renaming short ones", () => {
  assert.equal(pageFile(0, "image/jpeg", 999), "001.jpg");
  for (const count of [1000, 10001]) {
    const paths = Array.from({ length: count }, (_, index) => pageFile(index, "image/png", count));
    assert.deepEqual(paths, [...paths].sort());
  }
});

test("chapter paths remain sortable across the thousandth release", () => {
  const paths = [100, 101, 999, 1000].map(n => chapterFolder(n, "Chapter " + n, 4));
  assert.deepEqual(paths, [...paths].sort());
  assert.equal(chapterFolder(12.1, "Chapter 12.10", 5), "Chapter 00012.10");
  assert.equal(chapterFolder(12, "Chapter 12B", 4), "Chapter 0012B");
});

test("mixed PDF names preserve both the ordinal and range on UTF-8 filesystems", () => {
  assert.equal(pdfPartName(2, "", "Chapter-002", 10001), "00002-Chapter-002.pdf");
  const name = pdfPartName(10001, "𠮷".repeat(64), "-Chapter-012.10");
  assert.ok(Buffer.byteLength(name) <= 255);
  assert.match(name, /^10001-𠮷+-Chapter-012\.10\.pdf$/u);
  assert.equal(pdfPartName(3, "", "Chapter-015"), "0003-Chapter-015.pdf");
  assert.equal(pdfPartName(1, "The Sea", "-ch-1-10"), "0001-The-Sea-ch-1-10.pdf");
});

test("series publishing keeps corrected chapters separate and combines URL aliases", () => {
  const page = {
    shelfId: "s", sourcePage: "https://a.test/ink/chapter-12.10/", host: "a.test",
    savedAt: 1, order: 0, mime: "image/jpeg", width: 1, height: 1,
  };
  const pages = [
    { ...page, id: "c", title: "Chapter 12 image 1" },
    { ...page, id: "d", title: "Chapter 13 image 1" },
    { ...page, id: "e", sourcePage: page.sourcePage.slice(0, -1), title: "Chapter 12 image 2" },
  ];
  const [series] = buildLibrary(pages, [{ id: "s", name: "Ink" }], new Set(), "unsorted");
  const ordered = series.chapters.flatMap(ch => ch.pieces);
  const groups = groupArchivePages(ordered, series.chapters);
  assert.deepEqual([...groups.values()].map(({ chapter, group }) =>
    [chapter?.label, chapter?.number, group.map(row => row.id)]), [
    ["Chapter 12.10", 12.1, ["c", "e"]],
    ["Chapter 13", 13, ["d"]],
  ]);
  const [selection] = groupArchivePages([pages[1]], series.chapters).values();
  assert.equal(selection.chapter?.label, "Chapter 13");
  assert.equal(selection.chapter?.sourcePage, page.sourcePage);
});
