import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFHexString } from "pdf-lib";
import { chapterPdf } from "./chapter-pdf.ts";

// Valid 1x1 PNG (transparent)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

// Valid 1x1 JPEG
const TINY_JPG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAABP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AO//Z",
  "base64",
);

test("chapterPdf builds a valid multi-page PDF across PNG, JPEG, and transcoded WebP", async () => {
  const fakeWebp = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  let converted = 0;
  const blob = await chapterPdf(
    [
      { bytes: new Uint8Array(TINY_PNG), mime: "image/png" },
      { bytes: new Uint8Array(TINY_JPG), mime: "image/jpeg" },
      // Mislabeled mime header (says image/jpeg, actually WebP bytes)
      { bytes: fakeWebp, mime: "image/jpeg" },
    ],
    async () => {
      converted += 1;
      return new Uint8Array(TINY_JPG);
    },
  );
  assert.equal(converted, 1);
  assert.equal(blob.type, "application/pdf");

  const loaded = await PDFDocument.load(await blob.arrayBuffer());
  assert.equal(loaded.getPageCount(), 3);
  assert.deepEqual(loaded.getPage(0).getSize(), { width: 1, height: 1 });
  assert.deepEqual(loaded.getPage(2).getSize(), { width: 1, height: 1 });
});


test("assembled PDF keeps the selected order and each chapter's destination", async () => {
  const page = { bytes: new Uint8Array(TINY_PNG), mime: "image/png" };
  const pdf = await chapterPdf([{...page,chapter:"Chapter 12.5"},page,{...page,chapter:"Chapter 0"}],undefined,{title:"Volume A"});
  const doc = await PDFDocument.load(await pdf.arrayBuffer());
  assert.equal(doc.getTitle(),"Volume A");
  const root = doc.catalog.lookup(PDFName.of("Outlines"),PDFDict);
  const first = root.lookup(PDFName.of("First"),PDFDict);
  const last = first.lookup(PDFName.of("Next"),PDFDict);
  assert.equal(first.lookup(PDFName.of("Title"),PDFHexString).decodeText(),"Chapter 12.5");
  assert.equal(last.lookup(PDFName.of("Title"),PDFHexString).decodeText(),"Chapter 0");
  assert.equal(last.lookup(PDFName.of("Dest"),PDFArray).get(0),doc.getPage(2).ref);
});

test("lazy PDF assembly consumes each input before requesting the next and preserves outlines",async()=>{
  const log:string[]=[];
  async function* pages() {
    for(let i=0;i<4;i++) {
      log.push("load " + i);
      yield { bytes: new Uint8Array([i]), mime:"image/webp", chapter:i===2?"Second":undefined };
    }
  }
  const pdf = await chapterPdf(pages(),async bytes=>{
    log.push("convert " + bytes[0]);
    return new Uint8Array(TINY_JPG);
  });
  assert.deepEqual(log,[0,1,2,3].flatMap(i=>["load "+i,"convert "+i]));
  const doc = await PDFDocument.load(await pdf.arrayBuffer());
  assert.equal(doc.getPageCount(),4);
  const root = doc.catalog.lookup(PDFName.of("Outlines"),PDFDict);
  const first = root.lookup(PDFName.of("First"),PDFDict);
  assert.equal(first.lookup(PDFName.of("Dest"),PDFArray).get(0),doc.getPage(2).ref);
});

test("an encoding failure closes the PDF source iterator before reading further pages",async()=>{
  let closed=false;
  let loaded=0;
  async function* inputs() {
    try {
      for(let i=0;i<3;i++) {
        loaded++;
        yield {bytes:new Uint8Array([i]), mime:"image/webp"};
      }
    } finally {
      closed=true;
    }
  }
  await assert.rejects(chapterPdf(inputs(),async()=>{throw Error("Conversion failed");}),/Conversion failed/);
  assert.equal(closed,true);
  assert.equal(loaded,1);
});

test("PDF output uses the exact encoded range without an intermediate slice", async (t) => {
  const backing = new Uint8Array([255, 37, 80, 68, 70, 255]);
  const encoded = backing.subarray(1, 5);
  t.mock.method(encoded, "slice", () => assert.fail("unexpected full PDF copy"));
  t.mock.method(PDFDocument.prototype, "save", async () => encoded);
  const output = await chapterPdf([]);
  backing.fill(0);
  assert.equal(await output.text(), "%PDF");
});

test("Stop during a pending page read closes the iterator before conversion", async () => {
  const stop = new AbortController();
  let converted = 0;
  let closed = false;
  async function* inputs() {
    try {
      yield { bytes: TINY_PNG, mime: "image/png" };
      await Promise.resolve();
      stop.abort();
      yield { bytes: new Uint8Array([0]), mime: "image/webp" };
    } finally {
      closed = true;
    }
  }
  await assert.rejects(
    chapterPdf(
      inputs(),
      async () => {
        converted++;
        return new Uint8Array(TINY_JPG);
      },
      { signal: stop.signal },
    ),
    { name: "AbortError" },
  );
  assert.equal(converted, 0);
  assert.equal(closed, true);
});

test("cancelling a final conversion skips serialization and a cancelled save returns no blob", async (t) => {
  let stop = new AbortController();
  let saves = 0;
  t.mock.method(PDFDocument.prototype, "save", async () => {
    saves++;
    stop.abort();
    return new Uint8Array([0]);
  });
  const pages = [{ bytes: new Uint8Array([0]), mime: "image/webp" }];
  await assert.rejects(
    chapterPdf(
      pages,
      async () => {
        stop.abort();
        return new Uint8Array(TINY_JPG);
      },
      { signal: stop.signal },
    ),
    { name: "AbortError" },
  );
  assert.equal(saves, 0);
  stop = new AbortController();
  await assert.rejects(
    chapterPdf(pages, async () => new Uint8Array(TINY_JPG), { signal: stop.signal }),
    { name: "AbortError" },
  );
  assert.equal(saves, 1);
});

test("JPEG subarrays embed directly and after conversion without reading surrounding bytes", async () => {
  const bytes = new Uint8Array(TINY_JPG.length + 6);
  bytes.set(TINY_JPG, 3);
  const view = bytes.subarray(3, bytes.length - 3);
  let conversions = 0;
  const pdf = await chapterPdf(
    [
      { bytes: view, mime: "image/jpeg" },
      { bytes: new Uint8Array([0]), mime: "image/webp" },
    ],
    async () => {
      conversions++;
      return view;
    },
  );
  assert.equal(conversions, 1);
  const doc = await PDFDocument.load(await pdf.arrayBuffer());
  assert.deepEqual(
    doc.getPages().map((p) => p.getSize()),
    [
      { width: 1, height: 1 },
      { width: 1, height: 1 },
    ],
  );
});
