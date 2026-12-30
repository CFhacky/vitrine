import { createHash } from "node:crypto";
import { readBook, validatePage } from "./book-import.ts";
import { buildLibrary } from "./library.ts";
import { strict as assert } from "node:assert";
import test from "node:test";
import { crc32 } from "node:zlib";
import JSZip from "jszip";
import { archiveFiles } from "./archive-selection.ts";
import { newPages, planFolder, prepareFolder, previewFolderPage } from "./folder-import.ts";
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

test("refuse directory counts that silently omit a page", async () => {
  const zip = new JSZip();
  zip.file("1.png", png);
  zip.file("2.png", png);
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  const trailer = bytes.length - 22;
  bytes.writeUInt16LE(1, trailer + 8);
  bytes.writeUInt16LE(1, trailer + 10);
  await assert.rejects(
    archiveFiles(new File([new Uint8Array(bytes)], "partial.cbz")),
    /ambiguous/i,
  );
});

test("check the local filename and streamed descriptor only when a page is selected", async () => {
  const zip = new JSZip();
  zip.file("1.png", png);
  zip.file("2.png", png);
  for (const field of ["filename", "descriptor"]) {
    const bytes = await zip.generateAsync({ type: "nodebuffer", streamFiles: true });
    const offset =
      field === "filename"
        ? bytes.indexOf("2.png")
        : bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 7, 8])) + 4;
    assert.ok(offset > 4);
    bytes[offset] ^= 1;
    const [first, last] = await archiveFiles(new File([new Uint8Array(bytes)], "streamed.cbz"));
    // Preview followed by a second read for the import must remain possible.
    for (let i = 0; i < 2; i++) assert.deepEqual(Buffer.from(await first.arrayBuffer()), png);
    await assert.rejects(last.arrayBuffer(), /ambiguous/i, field);
  }
});

test("read streamed ZIP64 Unicode pages by their original order after a preview", async () => {
  const names = ["章/é 1.png", "章/水 2.png"];
  const chunks: BlobPart[] = [];
  await streamZip64(
    {
      length: names.length,
      async *produce() {
        for (const name of names) yield { name, blob: new Blob([png]) };
      },
    },
    async () =>
      new WritableStream({
        write(chunk) {
          chunks.push(new Uint8Array(chunk));
        },
      }),
    new AbortController().signal,
  );
  const files = await archiveFiles(new File(chunks, "本.cbz"));
  assert.deepEqual(
    files.map((f) => f.webkitRelativePath),
    names.map((path) => "本/" + path),
  );
  for (const f of [files[1], ...files]) {
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), png);
  }
});

test("reject overlapping selections in either order without rejecting a repeat preview", async () => {
  const zip = new JSZip();
  zip.file("1.png", png);
  zip.file("2.png", png);
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
  // Extend the first stored payload through the second local record. Both
  // names, sizes and CRCs still agree with their respective directory entries.
  const directory = bytes.readUInt32LE(bytes.length - 6);
  const first = bytes.subarray(30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28), directory);
  assert.ok(first.length > png.length * 2);
  for (const offset of [14, directory + 16]) {
    bytes.writeUInt32LE(crc32(first), offset);
    bytes.writeUInt32LE(first.length, offset + 4);
    bytes.writeUInt32LE(first.length, offset + 8);
  }
  for (const index of [0, 1]) {
    const files = await archiveFiles(new File([new Uint8Array(bytes)], "overlap.cbz"));
    const expected = index === 0 ? first : png;
    for (let read = 0; read < 2; read++)
      assert.deepEqual(Buffer.from(await files[index].arrayBuffer()), expected);
    await assert.rejects(files[1 - index].arrayBuffer(), /overlap/i);
  }
});

test("accept Python zipfile streamed ZIP64 Unicode names and data descriptors", async () => {
  // Generated with Python zipfile on a non-seekable BytesIO. Write the
  // fixture PNG above to ZipInfo("章/é.png") with ZIP_DEFLATED and
  // archive.open(info, "w", force_zip64=True). No Python needed to run.
  const zip = Buffer.from(
    "UEsDBC0ACAgIAAAAIQAAAAAA//////////8KABQA56ugL8OpLnBuZwEAEAAAAAAAAAAAAAAAAAAAAAAA" +
      "6wzwc+flkuJiYGDg9fRwCQLSjCDMwQIkt8rwMAEpbk8Xx5CKW8kpP/gZGFkZGdUlHqcBhRk8Xf1c1jkl" +
      "NAEAUEsHCDMzCnE/AAAAAAAAAEQAAAAAAAAAUEsBAi0DLQAICAgAAAAhADMzCnE/AAAARAAAAAoAAAAA" +
      "AAAAAAAAAIABAAAAAOeroC/DqS5wbmdQSwUGAAAAAAEAAQA4AAAAkwAAAAAA",
    "base64",
  );
  const files = await archiveFiles(new File([new Uint8Array(zip)], "Book.cbz"));
  assert.deepEqual(
    files.map((file) => file.webkitRelativePath),
    ["Book/章/é.png"],
  );
  assert.deepEqual(Buffer.from(await files[0].arrayBuffer()), png);
});

test("archive directory and page cancellation avoid stale reads and allow immediate retry", async () => {
  const data = await sample();
  const file = new File([new Uint8Array(data)], "reader.cbz");
  const original = file.slice.bind(file);
  let reads = 0;
  const stop = new AbortController();
  file.slice = (...args) => {
    reads++;
    return original(...args);
  };
  await assert.rejects(archiveFiles(file, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(reads, 0);
  const [first] = await archiveFiles(file);
  const before = reads;
  await assert.rejects(first.arrayBuffer(AbortSignal.abort()), { name: "AbortError" });
  assert.equal(reads, before);
  file.slice = (...args) => {
    stop.abort();
    return original(...args);
  };
  await assert.rejects(first.arrayBuffer(stop.signal), { name: "AbortError" });
  file.slice = original;
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), png);
});

test("a cancelled selected image cannot report progress or enter decoding", async () => {
  const stop = new AbortController();
  const plan = await planFolder(
    await archiveFiles(new File([new Uint8Array(await sample())], "pages.cbz")),
  );
  const entry = plan.series[0].chapters[0].files[0];
  entry.arrayBuffer = async () => {
    stop.abort();
    return new Uint8Array(png).buffer;
  };
  await assert.rejects(
    prepareFolder(plan, stop.signal, () => assert.fail("stale progress")),
    { name: "AbortError" },
  );
});

test("cancelled ComicInfo reads stop planning before the next chapter", async () => {
  const stop = new AbortController();
  const zip = new JSZip();
  for (const n of [1, 2]) {
    zip.file("Chapter " + n + "/1.png", png);
    zip.file("Chapter " + n + "/ComicInfo.xml", "<ComicInfo/>");
  }
  const files = await archiveFiles(
    new File([await zip.generateAsync({ type: "blob" })], "book.cbz"),
  );
  const [first, second] = files.filter((f) => f.name === "ComicInfo.xml");
  const read = first.arrayBuffer.bind(first);
  first.arrayBuffer = async () => {
    stop.abort();
    return read();
  };
  second.arrayBuffer = async () => assert.fail("stale metadata read");
  await assert.rejects(planFolder(files, undefined, stop.signal), { name: "AbortError" });
});

test("preview reports short reads, avoids hashing and recovers on the next page", async (t) => {
  const [first, next] = await archiveFiles(new File([new Uint8Array(await sample())], "pages.cbz"));
  const stop = new AbortController();
  const hash = t.mock.method(crypto.subtle, "digest");
  first.arrayBuffer = async () => new Uint8Array(png.subarray(0, -1)).buffer;
  await assert.rejects(previewFolderPage(first, stop.signal), /File changed/);
  const preview = await previewFolderPage(next, stop.signal);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
  assert.equal(hash.mock.callCount(), 0);
  const plan = await planFolder([next]);
  const [book] = await prepareFolder(plan);
  assert.equal(book.pages[0].sourceDigest?.length, 64);
  assert.equal(hash.mock.callCount(), 2);
});

test("a later ZIP chapter cannot silently combine editions with the same filename", async () => {
  async function later(name = "Batch.zip", path = "A Chapter 2", writer = "Indigo", extra = false) {
    const zip = new JSZip();
    zip.file("Chapter 1/1.png", "unselected");
    zip.file(path + "/1.png", png);
    zip.file(
      "ComicInfo.xml",
      `<ComicInfo><Series>Lake</Series><Writer>${writer}</Writer></ComicInfo>`,
    );
    if (extra) zip.file(path + "/2.png", png);
    const file = new File([await zip.generateAsync({ type: "blob" })], name);
    const plan = await planFolder(await archiveFiles(file));
    for (const chapter of plan.series[0].chapters) chapter.selected = chapter.label === "Chapter 2";
    const [book] = await prepareFolder(plan);
    assert.equal(book.title, "Lake");
    return book;
  }
  const original = await later();
  const saved = [
    { ...original.pages[0], id: "kept", shelfId: "s", savedAt: 1, order: 0, bytes: png.length },
  ];
  assert.equal(newPages(await later(), saved).length, 0);
  assert.equal(newPages(await later("Other.zip"), saved).length, 1);
  const renamed = await later("Batch.zip", "B Chapter 2", "Indigo", true);
  const recredited = await later("Batch.zip", "A Chapter 2", "Ochre", true);
  for (const edition of [renamed, recredited]) {
    assert.throws(() => newPages(edition, saved), /another series name/);
    assert.equal(newPages(edition, []).length, 2);
  }
  assert.equal(saved[0].artist, "Indigo");
  assert.equal(saved[0].notes, "Batch/A Chapter 2/1.png");
});

test("directory read failure does not expose a browser path", async () => {
  const file = new File([new Uint8Array(await sample())], "Private.cbz");
  file.slice = () => { throw new DOMException("file:///private/folio.invalid", "NotReadableError"); };
  await assert.rejects(archiveFiles(file), {
    message: "Could not read the selected file. Check access and select it again.",
  });
});

test("selected ZIP64 images are hashed without copying them back from their Blobs", async (t) => {
  const file = new File([new Uint8Array(await sample())], "pages.cbz");
  const plan = await planFolder(await archiveFiles(file));
  const read = Blob.prototype.arrayBuffer;
  let reread = 0;
  const hook = t.mock.method(Blob.prototype, "arrayBuffer", function (this: Blob) {
    if (this.type === "image/png") reread += this.size;
    return read.call(this);
  });
  const [book] = await prepareFolder(plan);
  hook.mock.restore();
  assert.equal(reread, 0);
  assert.equal(book.pages.length, 2);
  for (const page of book.pages) {
    assert.deepEqual(Buffer.from(await page.blob.arrayBuffer()), png);
    assert.equal(page.sourceDigest, createHash("sha256").update(png).digest("hex"));
  }
});

test("page digest matches the immutable byte range even if the caller reuses its buffer", async () => {
  const scratch = new Uint8Array(png.length + 5);
  scratch.set(png, 2);
  const work = validatePage(scratch.subarray(2, 2 + png.length), 1);
  scratch.fill(0);
  const page = await work;
  assert.deepEqual(Buffer.from(await page.blob.arrayBuffer()), png);
  assert.equal(page.sourceDigest, createHash("sha256").update(png).digest("hex"));
});

test("both archive readers keep Studio ordering separate from sortable ordinary chapters", async () => {
  for (const studio of [false, true]) {
    const zip = new JSZip();
    const order = studio ? ["1000", "12.1", "12A"] : ["12A", "12.1", "1000"];
    order.forEach((chapter, i) => {
      zip.file("000" + (i + 1) + (studio ? "-" : "_") + "Chapter-" + chapter + "/001.png", png);
    });
    const file = new File([await zip.generateAsync({ type: "blob" })], "Ink.cbz");
    const [selection] = await prepareFolder(await planFolder(await archiveFiles(file)));
    for (const book of [selection, await readBook(file)]) {
      const pieces = book.pages.map((page, i) => ({
        ...page, id: String(i), shelfId: "s", savedAt: i, order: i,
      }));
      pieces.push({
        ...pieces[0], id: "late", sourcePage: "https://example.org/chapter-200/", title: "Chapter 200 Page 1",
      });
      const [shelf] = buildLibrary(pieces, [{ id: "s", name: "Ink" }], new Set(), "unsorted");
      assert.deepEqual(
        shelf.chapters.map(ch => ch.label),
        (studio ? ["200", ...order] : ["12A", "12.1", "200", "1000"]).map(n => "Chapter " + n),
      );
    }
  }
});
