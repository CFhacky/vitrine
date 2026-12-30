import assert from "node:assert/strict";
import test from "node:test";
import { cbzDownloadName, cbzStored, pictureFileName, zipStored } from "./export-set.ts";

test("file names stay unique and in scan position", () => {
  const used = new Set<string>();
  const first = pictureFileName("Chapter 1 / plate", 0, "image/webp", used);
  const second = pictureFileName("Chapter 1 / plate", 1, "image/jpeg", used);
  assert.equal(first, "001-Chapter-1-plate.webp");
  assert.equal(second, "002-Chapter-1-plate.jpg");
});

test("a stored zip starts with a local file header and names the picture", async () => {
  const blob = await zipStored([{ name: "001-plate.webp", blob: new Blob(["picture"]) }]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.ok(new TextDecoder().decode(bytes).includes("001-plate.webp"));
});

test("cbz exports a valid stored archive with comicbook mime type", async () => {
  assert.equal(cbzDownloadName("Chapter 127"), "Chapter-127.cbz");
  const blob = await cbzStored([{ name: "Chapter-127/001.jpg", blob: new Blob(["page"]) }]);
  assert.equal(blob.type, "application/vnd.comicbook+zip");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
});


test("oversized archives stop before reading any image", async () => {
  const file = { name: "test", blob: { size: 4294967295 } as Blob };
  await assert.rejects(zipStored([file]), /ZIP limits/);
  await assert.rejects(zipStored(Array(65535).fill({ name: "a", blob: new Blob() })), /ZIP limits/);
});
