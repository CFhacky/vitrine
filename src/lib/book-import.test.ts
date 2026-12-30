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
