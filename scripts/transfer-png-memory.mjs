// node --experimental-strip-types scripts/transfer-png-memory.mjs [pages] [copy|reference]
// The setup child exits before the measured process opens the catalog.
// Each distinct grayscale PNG is approximately 1 MiB. No caller paths.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { previewTransfer } from "../src/desktop/transfer.ts";
import { decodeBackup } from "../src/lib/backup.ts";

const count = Number(process.argv[2] ?? 32);
const mode = process.argv[3] ?? "copy";
assert.ok(Number.isInteger(count) && count >= 1 && count <= 255);
assert.ok(mode === "copy" || mode === "reference");

function chunk(type, bytes) {
  const result = Buffer.alloc(12 + bytes.length);
  result.writeUInt32BE(bytes.length);
  result.write(type, 4);
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function page(i) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1024);
  header.writeUInt32BE(1024, 4);
  header[8] = 8;
  const lines = Buffer.alloc(1025 * 1024);
  for (let y = 0; y < 1024; y++) {
    lines.fill((y + i) % 256, y * 1025 + 1, (y + 1) * 1025);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(lines, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const hash = (data) => createHash("sha256").update(data).digest("hex");

async function seed(root) {
  const input = join(root, "input");
  const output = join(root, "catalog");
  await mkdir(input);
  await mkdir(output);
  const names = [];
  const expected = [];
  for (let i = 1; i <= count; i++) {
    const bytes = page(i);
    const name = i + ".png";
    await writeFile(join(input, name), bytes);
    names.push(name);
    expected.push(hash(bytes));
  }
  const db = await openLocalLibrary(output, input);
  try {
    assert.equal(await db.ingest(names.reverse(), mode), count);
  } finally {
    db.close();
  }
  if (mode === "copy") await rm(input, { recursive: true });
  return expected;
}

if (process.send) {
  const root = await new Promise((resolve) => process.once("message", resolve));
  process.send(await seed(root));
  process.disconnect();
} else {
  const root = await mkdtemp(join(tmpdir(), "vitrine-transfer-memory-"));
  try {
    const expected = await new Promise((resolve, reject) => {
      const child = fork(new URL(import.meta.url), process.argv.slice(2));
      let hashes;
      child.once("message", (data) => {
        hashes = data;
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 && hashes ? resolve(hashes) : reject(Error("Fixture setup failed")),
      );
      child.send(root);
    });
    assert.equal(new Set(expected).size, count);
    const db = await openLocalLibrary(
      join(root, "catalog"),
      mode === "copy" ? undefined : join(root, "input"),
    );
    try {
      const inputBytes = db.list().reduce((n, row) => n + Number(row.bytes), 0);
      const baseline = process.memoryUsage().rss;
      const initialPeak = process.resourceUsage().maxRSS;
      const start = performance.now();
      const result = await previewTransfer(db, "Reading order");
      const elapsedMs = Math.round(performance.now() - start);
      const peak = process.resourceUsage().maxRSS;
      const end = process.memoryUsage().rss;
      // Independent per-page readback occurs outside the transfer interval.
      const restored = await decodeBackup(result);
      const digests = [];
      for (const row of restored.pages)
        digests.push(hash(new Uint8Array(await row.blob.arrayBuffer())));
      assert.deepEqual(digests, expected);
      console.log(
        JSON.stringify({
          node: process.version,
          platform: process.platform,
          mode,
          count,
          inputBytes,
          outputBytes: result.size,
          elapsedMs,
          baselineBytes: baseline,
          initialPeakKiB: initialPeak,
          peakKiB: peak,
          endBytes: end,
          checked: digests.length,
        }),
      );
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
