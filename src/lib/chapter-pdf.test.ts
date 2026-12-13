import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { chapterPdf } from "./chapter-pdf.ts";

// Valid 1x1 PNG (transparent)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

// Valid 1x1 JPEG
const TINY_JPG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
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
