import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { archiveFiles } from "./archive-selection.ts";
import { decodeBackup, encodeBackup, type CabinetCopy } from "./backup.ts";
import { readBook } from "./book-import.ts";
import { planFolder, prepareFolder, previewFolderPage } from "./folder-import.ts";
import { copyHeldPage } from "./pdf-retention.ts";

const pages = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
].map((encoded) => Buffer.from(encoded, "base64"));

test("A corrupt deflated chapter stops import and a clean retry keeps held originals through a delta", async () => {
  const zip = new JSZip();
  zip.file("Chapter 1/1.png", pages[0]);
  zip.file("Chapter 2/private-2.png", pages[1]);
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const damaged = Buffer.from(bytes);
  const directory = damaged.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  assert.equal(damaged.readUInt16LE(directory + 10), 8);
  const local = damaged.readUInt32LE(directory + 42);
  // Keep both CRC declarations in agreement so extraction must catch the mismatch.
  damaged[directory + 16] ^= 1;
  damaged[local + 14] ^= 1;
  const archive = new File([damaged], "Book.cbz");
  const files = await archiveFiles(archive);
  const plan = await planFolder(files);
  const progress: number[] = [];
  const crc = { message: "Invalid CRC32" };
  await assert.rejects(
    prepareFolder(plan, undefined, (n) => progress.push(n)),
    crc,
  );
  assert.deepEqual(progress, [1]);
  await assert.rejects(previewFolderPage(files[1], new AbortController().signal), crc);
  await assert.rejects(readBook(archive), { message: "Damaged entry. Choose an intact archive." });
  plan.series[0].chapters[1].selected = false;
  const [partial] = await prepareFolder(plan);
  assert.equal(partial.pages.length, 1);
  assert.deepEqual(Buffer.from(await partial.pages[0].blob.arrayBuffer()), pages[0]);

  const repaired = new File([new Uint8Array(bytes)], "Book.cbz");
  const [book] = await prepareFolder(await planFolder(await archiveFiles(repaired)));
  const copy: CabinetCopy = {
    shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
    pages: book.pages.map((page, order) => ({
      ...page,
      id: String(order),
      order,
      shelfId: "unsorted",
      bytes: page.blob.size,
      savedAt: 1,
    })),
    journal: { jobs: [], quarantine: [] },
    preferences: {},
  };
  const full = await encodeBackup(copy);
  const second = copy.pages[1];
  // Keep the second chapter only as a nested original on a held page.
  copy.journal.quarantine.push({
    id: "held",
    rowKey: "unsorted",
    reason: "review",
    input: { ...book.pages[0], shelfId: "unsorted", originals: [second] },
  });
  copy.pages = [];
  const delta = await encodeBackup(copy, full);
  const restored = await decodeBackup(delta, full);
  const held = restored.journal.quarantine[0].input;
  const released = await copyHeldPage(held);
  const original = released.originals![0];
  assert.notEqual(original.blob, held.originals![0].blob);
  assert.deepEqual(Buffer.from(await original.blob.arrayBuffer()), pages[1]);
  assert.equal(original.sourcePage, second.sourcePage);
  assert.equal(original.sourceDigest, second.sourceDigest);
  held.originals![0].blob = held.blob;
  await assert.rejects(copyHeldPage(held), /checksum/);
  assert.deepEqual(Buffer.from(await original.blob.arrayBuffer()), pages[1]);
});
