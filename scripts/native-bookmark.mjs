// node --experimental-strip-types --expose-gc scripts/native-bookmark.mjs
// Compare repeated runs of one revision at a time. This measures host
// bookmark checks, excluding image decode, rendering and IPC.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";

const count = 5000;
const checks = 1500;
const turns = 100;
const root = await mkdtemp(join(tmpdir(), "vitrine-bookmark-"));
const source = join(root, "input");
const catalog = join(root, "managed");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);
const ms = (t) => +(performance.now() - t).toFixed(2);
try {
  await mkdir(source);
  await mkdir(catalog);
  await writeFile(join(source, "1.png"), png);
  const writer = await openLocalLibrary(catalog, source);
  try {
    await writer.ingest(["1.png"], "copy");
  } finally {
    writer.close();
  }
  // Give each ordinal its own real revision of the same managed object.
  const db = new DatabaseSync(join(catalog, "catalog.sqlite"));
  try {
    db.prepare(
      `WITH RECURSIVE seq(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
      INSERT INTO history(name,digest,mode,bytes,width,height)
      SELECT i||'.png',digest,mode,bytes,width,height FROM seq,history WHERE revision=1`,
    ).run(count);
  } finally {
    db.close();
  }
  await rm(source, { recursive: true });

  globalThis.gc?.();
  const baseline = process.memoryUsage().heapUsed;
  const start = performance.now();
  const book = await openResumableBook(catalog);
  try {
    assert.equal(book.pages.length, count);
    assert.equal(book.resume().status, "none");
    const opened = ms(start);
    assert.deepEqual((await book.read(1)).bytes, png);
    const first = ms(start);
    await book.read(count);
    book.remember(count);
    globalThis.gc?.();
    const heapKiB = Math.round((process.memoryUsage().heapUsed - baseline) / 1024);
    const probe = performance.now();
    for (let i = 0; i < checks; i++) assert.equal(book.resume().ordinal, count);
    const resolveLast = ms(probe);
    const navigating = performance.now();
    for (let turn = 0; turn < turns; turn++) {
      const ordinal = count - 1 + (turn % 2);
      assert.deepEqual((await book.read(ordinal)).bytes, png);
      book.remember(ordinal);
    }
    const readAndSave = ms(navigating);
    console.log(
      JSON.stringify({
        node: process.version,
        count,
        checks,
        turns,
        ms: { opened, first, resolveLast, readAndSave },
        heapKiB,
        peakRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  } finally {
    book.close();
  }
  const next = await openResumableBook(catalog);
  try {
    assert.deepEqual(next.resume(), { status: "ready", ordinal: count });
  } finally {
    next.close();
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
