import { strict as assert } from "node:assert";
import test from "node:test";
import JSZip from "jszip";
import { archiveFiles } from "./archive-selection.ts";
import { planFolder, prepareFolder } from "./folder-import.ts";
import { streamZip64 } from "./stream-archive.ts";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
test("select deflated pages and read metadata without loading the archive in one buffer", async () => {
  const zip = new JSZip();
  zip.file("Chapter 2/1.png", png);
  zip.file("other.bin", new Uint8Array(2 * 1024 * 1024), { compression: "STORE" });
  zip.file("Chapter 2/ComicInfo.xml", "<ComicInfo><Series>Indigo</Series></ComicInfo>");
  zip.file("Chapter 2/2.png", png);
  const file = new File(
    [await zip.generateAsync({ type: "blob", compression: "DEFLATE" })],
    "Small.zip",
  );
  file.arrayBuffer = () => {
    throw Error("whole file read");
  };
  const plan = await planFolder(await archiveFiles(file));
  const [book] = await prepareFolder(plan);
  assert.equal(book.title, "Indigo");
  assert.equal(book.pages.length, 2);
  assert.deepEqual(Buffer.from(await book.pages[1].blob.arrayBuffer()), png);
});
async function sample() {
  const parts: BlobPart[] = [];
  await streamZip64(
    ["0001-Chapter 2/1.png", "0002-Chapter 1/1.png"].map((name) => ({
      name,
      blob: new Blob([png]),
    })),
    async () =>
      new WritableStream({
        write(part) {
          parts.push(new Uint8Array(part));
        },
      }),
    new AbortController().signal,
  );
  return Buffer.from(await new Blob(parts).arrayBuffer());
}
test("ZIP64 selective import does not inflate omitted images and rejects CRC failure on selection", async () => {
  const bytes = await sample();
  const off = bytes.indexOf(png);
  assert.ok(off > 0);
  bytes[off + 40] ^= 1;
  const plan = await planFolder(await archiveFiles(new File([new Uint8Array(bytes)], "Long.cbz")));
  const first = plan.series[0].chapters[0];
  first.selected = false;
  const [book] = await prepareFolder(plan);
  assert.equal(book.pages.length, 1);
  assert.match(book.pages[0].sourcePage, /position-0002/);
  first.selected = true;
  await assert.rejects(prepareFolder(plan), /signature|CRC/i);
});
test("reject unsafe, duplicate and truncated ZIP directories before selecting chapters", async () => {
  for (const name of ["../bad.png", "ABC.png"]) {
    const zip = new JSZip();
    zip.file("abc.png", png);
    zip.file(name, png);
    await assert.rejects(
      archiveFiles(new File([await zip.generateAsync({ type: "blob" })], "bad.zip")),
      /Unsafe/,
    );
  }
  const bytes = await sample();
  await assert.rejects(
    archiveFiles(new File([new Uint8Array(bytes.subarray(0, -2))], "broken.zip")),
    /intact/,
  );
});
