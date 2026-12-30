import { createHash } from "node:crypto";
import { pageDigest } from "./page-digest.ts";
import test from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { readBook, isBookArchive } from "./book-import.ts";
import { cbzStored } from "./export-set.ts";
import { comicInfo, buildLibrary } from "./library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const page = new Blob([png]);
test("Vitrine's own CBZ export imports original bytes and groups the correct pages with ComicInfo", async () => {
  const archive = await cbzStored(
    [10, 2].flatMap((number) => {
      const dir = "Red-Ash/Chapter 0" + number + "/";
      const xml = comicInfo({
        series: "Red & Ash",
        number,
        title: "Chapter " + number,
        pageCount: 3,
        web: "",
        pageWidth: 1,
        pageHeight: 1,
      });
      return [
        ...[11, 2, 1].map((index) => ({
          name: dir + index + ".jpg",
          blob: page,
        })),
        { name: dir + "ComicInfo.xml", blob: new Blob([xml]) },
      ];
    }),
  );
  const file = new File([archive], "demo.CBZ");
  assert.equal(isBookArchive(file), true);
  const book = await readBook(file);
  for (const p of book.pages)
    assert.equal(
      p.sourceDigest,
      createHash("sha256").update(png).digest("hex"),
    );
  assert.equal(book.title, "Red & Ash");
  assert.equal(book.chapters, 2);
  assert.equal(book.pages[0].mime, "image/png");
  assert.deepEqual(
    book.pages.map((p) => p.notes.split("/").at(-1)),
    ["1.jpg", "2.jpg", "11.jpg", "1.jpg", "2.jpg", "11.jpg"],
  );
  assert.deepEqual(Buffer.from(await book.pages[0].blob.arrayBuffer()), png);
  const pieces = book.pages.map((p, i) => ({
    ...p,
    id: String(i),
    shelfId: "s",
    order: i,
    savedAt: i,
  }));
  const lib = buildLibrary(
    pieces,
    [{ id: "s", name: book.title }],
    new Set(),
    "unsorted",
  );
  assert.deepEqual(
    lib[0].chapters.map((ch) => [ch.label, ch.pieces.length]),
    [
      ["Chapter 2", 3],
      ["Chapter 10", 3],
    ],
  );
});
test("deflated, flat archives keep decimal labels and ignore platform metadata", async () => {
  const zip = new JSZip();
  zip.file("02.png", png);
  zip.file("__MACOSX/01.png", "ignored");
  zip.file("01.png", png);
  const blob = await zip.generateAsync({
    type: "blob",
    compression: "DEFLATE",
  });
  const book = await readBook(new File([blob], "Dust - Chapter 12.5.zip"));
  assert.equal(book.title, "Dust");
  assert.deepEqual(
    book.pages.map((p) => p.title),
    ["Chapter 12.5 Page 1", "Chapter 12.5 Page 2"],
  );
});
test("bad checksums, paths, content, and oversized decoded images stop import", async () => {
  const raw = new Uint8Array(
    await (await cbzStored([{ name: "p.png", blob: page }])).arrayBuffer(),
  );
  raw[40] ^= 255;
  await assert.rejects(readBook(new File([raw], "bad.zip")), /Damaged/);
  const huge = Buffer.from(png);
  huge.writeUInt32BE(99999, 16);
  huge.writeUInt32BE(99999, 20);
  for (const [name, blob] of [
    ["../bad.png", page],
    ["bad.png", new Blob(["noise"])],
    ["big.png", new Blob([huge])],
  ] as const) {
    const archive = await cbzStored([{ name, blob }]);
    await assert.rejects(
      readBook(new File([archive], "bad.cbz")),
      /Unsafe|Unrecognized|oversized/,
    );
  }
});
test("flat book digest matches the original image, not the ZIP or filename", async () => {
  const zip = new JSZip();
  zip.file("single.png", png);
  const blob = await zip.generateAsync({ type: "blob" });
  const book = await readBook(new File([blob], "Unnumbered.zip"));
  assert.equal(book.pages[0].title, "Chapter 1 Page 1");
  assert.equal(
    book.pages[0].sourceDigest,
    createHash("sha256").update(png).digest("hex"),
  );
  assert.notEqual(book.pages[0].sourceDigest, await pageDigest(blob));
  assert.equal(
    await pageDigest(new Blob(["abc"])),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
import {
  FolderDrafts,
  folderSelection,
  planFolder,
  prepareFolder,
  newPages,
} from "./folder-import.ts";
import type { Piece } from "./cabinet-store.ts";

function fileAt(path: string, data: BlobPart = png) {
  const file = new File([data], path.split("/").at(-1)!);
  Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
}

test("folder previews series, chapters and pages in natural order before writing", async () => {
  const files = [
    fileAt("Comics/Saga 10/Chapter 1/1.png"),
    fileAt("Comics/Saga 2/Chapter 10/3.png"),
    fileAt("Comics/Saga 2/Chapter 2/10.png"),
    fileAt("Comics/Saga 2/Chapter 2/2.png"),
    fileAt("Comics/Saga 2/Chapter 2/1.png"),
    fileAt("Comics/Saga 2/.thumbs/1.png"),
    fileAt("Comics/Saga 2/Chapter 2/readme.txt", "Ignore"),
  ];
  const plan = await planFolder(files);
  assert.equal(plan.layout, "library");
  assert.deepEqual(
    plan.series.map((s) => s.title),
    ["Saga 2", "Saga 10"],
  );
  assert.equal(plan.ignored, 2);
  assert.deepEqual(
    plan.series[0].chapters.map((c) => c.label),
    ["Chapter 2", "Chapter 10"],
  );
  assert.equal(folderSelection(plan).count, 5);
  plan.series[1].chapters[0].selected = false;
  const result = await prepareFolder(plan);
  assert.equal(result.length, 1);
  assert.deepEqual(
    result[0].pages.map((p) => p.notes.split("/").at(-1)),
    ["1.png", "2.png", "10.png", "3.png"],
  );
  assert.deepEqual(
    Buffer.from(await result[0].pages[0].blob.arrayBuffer()),
    png,
  );
  assert.equal(
    result[0].pages[0].sourceDigest,
    createHash("sha256").update(png).digest("hex"),
  );
});

test("folder metadata, chapter labels and selection override automatic grouping", async () => {
  const files = [
    fileAt("Volumes/Volume 2/Chapter 1/1.png"),
    fileAt("Volumes/Volume 1/Chapter 1/1.png"),
    fileAt(
      "Volumes/ComicInfo.xml",
      "<ComicInfo><Series>Ink &amp; Stone</Series><Writer>J. Ellis</Writer></ComicInfo>",
    ),
  ];
  const plan = await planFolder(files);
  assert.equal(plan.layout, "series");
  assert.equal(plan.series[0].title, "Ink & Stone");
  assert.throws(() => folderSelection(plan), /different label/);
  plan.series[0].chapters[1].label = "Chapter 1.5";
  assert.equal((await prepareFolder(plan))[0].pages[1].artist, "J. Ellis");
  assert.equal((await planFolder(files, "library")).series.length, 2);
});

test("folder regrouping keeps excluded paths only for this picker", async () => {
  const files = [
    fileAt("Volumes/Volume 2/Chapter 1/1.png"),
    fileAt("Volumes/Volume 1/Chapter 1/1.png"),
  ];
  const library = await planFolder(files, "library");
  library.series[1].chapters[0].selected = false;
  const series = await planFolder(files, "series", undefined, library);
  assert.deepEqual(
    series.series[0].chapters.map((chapter) => [chapter.path, chapter.selected]),
    [
      ["Volumes/Volume 1/Chapter 1", true],
      ["Volumes/Volume 2/Chapter 1", false],
    ],
  );
  assert.equal(folderSelection(series).count, 1);
  const regrouped = await planFolder(files, "library", undefined, series);
  assert.equal(folderSelection(regrouped).count, 1);
  assert.equal(folderSelection(await planFolder(files, "library")).count, 2);
});

test("folder edits follow paths and exact series membership across regrouping", async () => {
  const metadata = (series: string, artist: string) =>
    `<ComicInfo><Series>${series}</Series><Writer>${artist}</Writer></ComicInfo>`;
  const files = [
    fileAt("Volumes/ComicInfo.xml", metadata("Collected", "Editor")),
    fileAt("Volumes/A/ComicInfo.xml", metadata("First", "A")),
    fileAt("Volumes/B/ComicInfo.xml", metadata("Second", "B")),
    fileAt("Volumes/A/Chapter 1/1.png"),
    fileAt("Volumes/B/Chapter 1/1.png"),
  ];
  const drafts = new FolderDrafts();
  const library = await planFolder(files, "library");
  const [first, second] = library.series;
  first.title = "Volume A";
  second.title = "Volume B";
  drafts.rememberTitle(first);
  drafts.rememberTitle(second);
  first.chapters[0].label = "Chapter 9";
  drafts.rememberLabel(first.chapters[0]);

  const merged = await planFolder(files, "series", undefined, library);
  drafts.restore(merged);
  const [group] = merged.series;
  assert.equal(group.title, "Collected");
  assert.deepEqual(
    group.chapters.map((chapter) => [chapter.label, chapter.artist]),
    [["Chapter 9", "Editor"], ["Chapter 1", "Editor"]],
  );
  group.chapters[1].selected = false;
  group.title = "Bundle";
  drafts.rememberTitle(group);

  const split = await planFolder(files, "library", undefined, merged);
  drafts.restore(split);
  assert.deepEqual(
    split.series.map(({ title, chapters: [ch] }) => [title, ch.label, ch.artist, ch.selected]),
    [["Volume A", "Chapter 9", "A", true], ["Volume B", "Chapter 1", "B", false]],
  );
  const again = await planFolder(files, "series");
  again.series[0].chapters.reverse();
  drafts.restore(again);
  assert.equal(again.series[0].title, "Bundle");
  const fresh = await planFolder(files, "library");
  new FolderDrafts().restore(fresh);
  assert.equal(fresh.series[0].title, "First");
  assert.equal(fresh.series[0].chapters[0].label, "Chapter 1");
});

test("blank folder drafts stay blank for validation", async () => {
  const files = [fileAt("Book/Chapter 3/1.png")];
  const drafts = new FolderDrafts();
  const [series] = (await planFolder(files)).series;
  series.title = "";
  series.chapters[0].label = "";
  drafts.rememberTitle(series);
  drafts.rememberLabel(series.chapters[0]);
  const regrouped = await planFolder(files, "library");
  drafts.restore(regrouped);
  assert.equal(regrouped.series[0].title, "");
  assert.equal(regrouped.series[0].chapters[0].label, "");
  assert.throws(() => folderSelection(regrouped), /series name/);
  regrouped.series[0].title = "Book";
  assert.throws(() => folderSelection(regrouped), /different label/);
});

test("same file in same folder is skipped, changed copies are flagged", async () => {
  const [book] = await prepareFolder(
    await planFolder([fileAt("Title/page 1.png")]),
  );
  const saved: Piece = {
    ...book.pages[0],
    id: "page",
    shelfId: "s",
    savedAt: 1,
    order: 0,
    bytes: png.length,
  };
  assert.equal(newPages(book, [saved]).length, 0);
  assert.throws(
    () => newPages(book, [{ ...saved, sourceDigest: "other" }]),
    /changed/,
  );
  assert.throws(
    () => newPages(book, [{ ...saved, title: "Chapter 1 Page 2" }]),
    /changed/,
  );
});

test("malformed, oversized, empty or cancelled folder imports produce no page batch", async () => {
  await assert.rejects(
    planFolder([fileAt("Root/../traversal.png")]),
    /structure/,
  );
  await assert.rejects(
    planFolder([fileAt("Root/a.png"), fileAt("Root/A.PNG")]),
    /Duplicate/,
  );
  await assert.rejects(
    planFolder([fileAt("Root/Only text.txt")]),
    /No supported/,
  );
  const huge = fileAt("Root/1.png");
  Object.defineProperty(huge, "size", { value: 33 * 1024 * 1024 });
  const big = await planFolder([huge]);
  assert.throws(() => folderSelection(big), /32 MiB/);
  await assert.rejects(
    prepareFolder(
      await planFolder([fileAt("Root/1.png"), fileAt("Root/2.png", "bad")]),
    ),
    /Unrecognized/,
  );
  const stop = new AbortController();
  const plan = await planFolder([fileAt("Root/1.png"), fileAt("Root/2.png")]);
  await assert.rejects(
    prepareFolder(plan, stop.signal, () => stop.abort()),
    { name: "AbortError" },
  );
});

test("a damaged CBZ must not expose inner filenames from the archive parser", async () => {
  const zip = new JSZip();
  zip.file("private-cabinet?source=folio.invalid.png", png);
  const raw = await zip.generateAsync({ type: "nodebuffer" });
  const directory = raw.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  assert.ok(directory > 0);
  // Unsupported compression. JSZip includes the entire inner filename in its error.
  raw.writeUInt16LE(99, 8);
  raw.writeUInt16LE(99, directory + 10);
  await assert.rejects(readBook(new File([new Uint8Array(raw)], "book.cbz")), {
    message: "Could not open this archive. Choose an intact, unencrypted ZIP or CBZ.",
  });
});

test("image validation reports position without the source path or title", async () => {
  const name = "Private?folio.invalid.png";
  const zip = new JSZip();
  zip.file(name, "bad");
  const damaged = new File([await zip.generateAsync({ type: "blob" })], "book.cbz");
  const error = { message: "Unrecognized image at page 1." };
  await assert.rejects(readBook(damaged), error);
  await assert.rejects(prepareFolder(await planFolder([fileAt("Private/" + name, "bad")])), error);
});

test("browser read errors stay private while cancellation still wins", async () => {
  const issue = new DOMException("file:///private/folio.invalid", "NotReadableError");
  const file = fileAt("Private/folio.invalid.png");
  const plan = await planFolder([file]);
  const book = new File([png], "Private.cbz");
  file.arrayBuffer = book.arrayBuffer = async () => { throw issue; };
  const error = { message: "Could not read the selected file. Check access and select it again." };
  await assert.rejects(readBook(book), error);
  await assert.rejects(prepareFolder(plan), error);
  const controller = new AbortController();
  file.arrayBuffer = async () => {
    controller.abort();
    throw issue;
  };
  await assert.rejects(prepareFolder(plan, controller.signal), { name: "AbortError" });
});

test("a detached folder does not block cancellation or a fresh selection", async () => {
  const file = fileAt("Series/1.png");
  const read = file.arrayBuffer.bind(file);
  let begin!: () => void;
  let fail!: (reason: Error) => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  file.arrayBuffer = () => new Promise<ArrayBuffer>((_, reject) => {
    fail = reject;
    begin();
  });
  const controller = new AbortController();
  const result = prepareFolder(await planFolder([file]), controller.signal, () =>
    assert.fail("stale file advanced import"),
  );
  await started;
  controller.abort();
  try {
    const outcome = await Promise.race([
      result.then(() => "saved", (error) => error.name),
      new Promise((resolve) => setImmediate(() => resolve("still waiting"))),
    ]);
    assert.equal(outcome, "AbortError");
    file.arrayBuffer = read;
    const [retry] = await prepareFolder(await planFolder([file]));
    assert.equal(retry.pages.length, 1);
    assert.deepEqual(Buffer.from(await retry.pages[0].blob.arrayBuffer()), png);
  } finally {
    fail(new DOMException("private-fixture", "NotReadableError"));
  }
});

test("folder and CBZ reject the same normalized path before choosing either copy", async () => {
  const paths = ["Root/Café.png", "Root/CAFE\u0301.PNG"];
  await assert.rejects(planFolder(paths.map((path) => fileAt(path))), /Duplicate path/);
  const archive = new JSZip();
  for (const path of paths) archive.file(path, png);
  const bytes = await archive.generateAsync({ type: "blob" });
  await assert.rejects(readBook(new File([bytes], "test.cbz")), /duplicate archive path/);
});

test("ComicInfo keeps multilingual text and replaces only characters forbidden in XML 1.0", async () => {
  const series = '星 & <الفجر> "夜" 𠮷 🌙';
  const xml = comicInfo({
    series: series + "\0\u0008\u000b\ud800\ufffe\uffff",
    title: "第１２話\t\n\r\u001f",
    web: "https://example.org/?a=1&b=2",
    number: 12,
    pageCount: 1,
    pageWidth: 1,
    pageHeight: 1,
  });
  assert.ok(xml.includes("<Title>第１２話\t\n\r�</Title>"));
  assert.ok(xml.includes("a=1&amp;b=2"));
  const zip = await cbzStored([
    { name: "巻/第１２話/0001.png", blob: page },
    { name: "巻/第１２話/ComicInfo.xml", blob: new Blob([xml]) },
  ]);
  const book = await readBook(new File([zip], "series.cbz"));
  assert.equal(book.title, series + "�".repeat(6));
  assert.equal(book.pages[0].title, "Chapter 12 Page 1");
  assert.deepEqual(Buffer.from(await book.pages[0].blob.arrayBuffer()), png);
});

test("explicit local chapter labels share stable IDs with equivalent numbered imports", async () => {
  const plan = await planFolder([fileAt("Volume/Chapter 12/0001.png")]);
  const chapter = plan.series[0].chapters[0];
  const [original] = await prepareFolder(plan);
  for (const label of ["第１２話", "第12章", "第12话", "제 12화", "الفصل ١٢", "الفصل ۱۲"]) {
    chapter.label = label;
    const [edited] = await prepareFolder(plan);
    assert.equal(edited.pages[0].imageUrl, original.pages[0].imageUrl);
    assert.equal(edited.pages[0].title, "Chapter 12 Page 1");
  }
  for (const label of ["作品2025", "第①章", "第12", "الفصل 1.2", "제 12화 3"]) {
    chapter.label = label;
    assert.throws(() => folderSelection(plan), /different label/);
  }
  const duplicate = await planFolder([fileAt("Volume/Chapter 12/1.png"), fileAt("Volume/Chapter 13/2.png")]);
  duplicate.series[0].chapters[1].label = "第１２話";
  assert.throws(() => folderSelection(duplicate), /different label/);
});

test("ComicInfo preserves distinct releases if an external reader renames the folders", async () => {
  const tokens = ["12.1", "12.10", "12A", "12B", "12-extra-2"];
  const archive = await cbzStored(tokens.flatMap((token, i) => {
    const title = "000" + (i + 1) + "-Chapter 0" + token;
    const xml = comicInfo({
      title, series: "Sky", number: parseFloat(token), pageCount: 1, web: "", pageWidth: 1, pageHeight: 1,
    });
    return [
      { name: "set" + i + "/ComicInfo.xml", blob: new Blob([xml]) },
      { name: "set" + i + "/001.png", blob: page },
    ];
  }));
  const book = await readBook(new File([archive], "Sky.cbz"));
  assert.deepEqual(book.pages.map(p => p.title),
    ["12.1", "12.10", "12A", "12B", "12 Extra 2"].map(n => "Chapter " + n + " Page 1"));
  assert.equal(new Set(book.pages.map(p => p.sourcePage)).size, tokens.length);
});
