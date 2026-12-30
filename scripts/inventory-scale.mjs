// node --experimental-strip-types --expose-gc scripts/inventory-scale.mjs
// Exercise a large history and queue without writing a matching archive.
// All storage is synthetic. Compare elapsed times across repeated runs on
// one host. Peak RSS includes setup and earlier scans in this process.
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const root = await mkdtemp(join(tmpdir(), "vitrine-scale-"));
const store = join(root, "store"),
  source = join(root, "input");
const missing = 65536,
  pending = 16384,
  files = 128;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const usage = () => ({
  rss: process.memoryUsage().rss,
  heap: process.memoryUsage().heapUsed,
  maxRssKB: process.resourceUsage().maxRSS,
});
console.log(
  new Date().toISOString(),
  JSON.stringify({ node: process.version, history: missing + files, queue: pending + 1, files }),
);
try {
  await mkdir(store);
  await mkdir(source);
  const names = [];
  for (let i = 0; i < files; i++) {
    names.push(i + ".png");
    await writeFile(join(source, names.at(-1)), Buffer.concat([png, Buffer.from([i])]));
  }
  const db = await openLocalLibrary(store, source);
  try {
    await db.ingest(names, "copy");
    await db.queueCopy([names[0]]);
  } finally {
    db.close();
  }
  const file = join(store, "catalog.sqlite");
  const s = new DatabaseSync(file);
  try {
    s.exec(`
      WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ${missing})
      INSERT INTO history(name,digest,mode,bytes,width,height)
        SELECT 'hist-'||(x%256), printf('%064x',x), 'copy', 42,1,1 FROM c;
      WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ${pending})
      INSERT INTO copy_queue(id,name,digest)
        SELECT 'pending-'||(x/1024), 'waiting-'||x, printf('%064x',x+${missing}) FROM c;
    `);
  } finally {
    s.close();
  }
  console.log("catalogBytes", (await stat(file)).size);
  const offline = await openLocalLibrary(store);
  try {
    for (const mode of ["inventory", "verifyCopies"]) {
      for (const abort of [true, false]) {
        globalThis.gc?.();
        const initial = usage();
        const controller = new AbortController();
        if (abort) setImmediate(() => controller.abort());
        const start = performance.now();
        const result = offline[mode](controller.signal);
        const synchronousMs = performance.now() - start;
        if (abort) await assert.rejects(result, { name: "AbortError" });
        else {
          const report = await result;
          assert.equal(report.managed, files);
          assert.equal(report.missing, missing);
          if (mode === "verifyCopies") assert.equal(report.verified, files);
        }
        console.log(
          JSON.stringify({
            mode,
            abort,
            synchronousMs,
            elapsedMs: performance.now() - start,
            initial,
            final: usage(),
          }),
        );
      }
    }
  } finally {
    offline.close();
  }
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
console.log(new Date().toISOString());
