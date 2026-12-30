// node --experimental-strip-types scripts/transfer-memory.mjs [128|256]
// Run each size in a fresh process. RSS measurements include native libraries
// and earlier operations. The final decode is measured separately from export.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, statfs, writeFile } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { previewTransfer } from "../src/desktop/transfer.ts";
import { decodeBackup } from "../src/lib/backup.ts";

const size = Number(process.argv[2] ?? 128);
assert.ok([128, 256].includes(size));
const mib = 1024 ** 2;
const disk = await statfs(process.cwd());
assert.ok(disk.bavail * disk.bsize > (size * 2 + 512) * mib, "Insufficient workspace");
assert.ok(freemem() > (size * 4 + 512) * mib, "Insufficient available memory");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const peak = () => Math.round(process.resourceUsage().maxRSS / 1024);

// Each BMP has 1,023 rows of 1,024 32-bit pixels and a 4 KiB header region.
// Distinct colors prevent the native store from deduplicating the payload.
function makePage(index) {
  const page = Buffer.alloc(4 * mib);
  page.write("BM");
  page.writeUInt32LE(page.length, 2);
  page.writeUInt32LE(4096, 10);
  page.writeUInt32LE(40, 14);
  page.writeInt32LE(1024, 18);
  page.writeInt32LE(1023, 22);
  page.writeUInt16LE(1, 26);
  page.writeUInt16LE(32, 28);
  page.writeUInt32LE(page.length - 4096, 34);
  page.fill(Buffer.from([index, 127, 255 - index, 0]), 4096);
  return page;
}

const root = await mkdtemp(join(process.cwd(), ".transfer-memory-"));
const source = join(root, "source");
const output = join(root, "output");
let db;
try {
  await mkdir(source);
  await mkdir(output);
  const expected = new Map();
  for (let i = 1; i <= size / 4; i++) {
    const name = i + ".bmp";
    const page = makePage(i);
    await writeFile(join(source, name), page);
    expected.set(name, sha(page));
  }
  db = await openLocalLibrary(output, source);
  assert.equal(await db.ingest([...expected.keys()], "copy"), expected.size);
  db.close();
  db = undefined;
  await rm(source, { recursive: true });
  db = await openLocalLibrary(output);

  // Interrupt the third real managed read. No additional page should start.
  const controller = new AbortController();
  let reads = 0;
  const interruptible = {
    ...db,
    async read(revision, signal) {
      const bytes = await db.read(revision, signal);
      if (++reads === 3) controller.abort();
      return bytes;
    },
  };
  await assert.rejects(previewTransfer(interruptible, "Synthetic", controller.signal), {
    name: "AbortError",
  });
  assert.equal(reads, 3);
  const before = peak();
  const start = performance.now();
  const backup = await previewTransfer(db, "Synthetic");
  const ms = Math.round(performance.now() - start);
  const transfer = peak();
  const { pages } = await decodeBackup(backup);
  assert.equal(pages.length, expected.size);
  for (const [i, page] of pages.entries()) {
    const name = i + 1 + ".bmp";
    assert.equal(page.notes, "Synthetic/" + name);
    assert.equal(page.width, 1024);
    assert.equal(page.height, 1023);
    assert.equal(page.sourceDigest, expected.get(name));
    assert.equal(sha(new Uint8Array(await page.blob.arrayBuffer())), expected.get(name));
  }
  console.log(
    JSON.stringify({
      sizeMiB: size,
      backupBytes: backup.size,
      cancelledAfterReads: reads,
      verified: pages.length,
      ms,
      peakRssMiB: { before, transfer, readback: peak() },
    }),
  );
} finally {
  db?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
