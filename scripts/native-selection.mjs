// node --experimental-strip-types scripts/native-selection.mjs
// Metadata and notification costs on tiny, repeated images. Compare repeated
// runs on one host. Peak RSS includes worker startup and earlier phases.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQueuedCopies } from "../src/desktop/copy-worker.ts";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { watchFolder } from "../src/desktop/watch-folder.ts";

const images = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
].map((data) => Buffer.from(data, "base64"));
const root = await mkdtemp(join(tmpdir(), "vitrine-selection-"));
const source = join(root, "source");
const directory = join(root, "catalog");
const selected = [];
const expected = new Map();
const elapsed = (start) => Math.round((performance.now() - start) * 10) / 10;
const ms = {};
const watched = 32;
const stopAt = 16;
try {
  await mkdir(directory);
  await mkdir(source);
  for (let chapter = 0; chapter < 3; chapter++) {
    const path = "📚/章" + chapter;
    await mkdir(join(source, path), { recursive: true });
    for (let page = 0; page < 32; page++) {
      const name = path + "/" + page + ".png";
      selected.push(name);
      expected.set(name, images[page % 2]);
    }
  }
  for (let i = 0; i < watched; i++) expected.set(i + ".png", images[i % 2]);
  for (const [name, data] of expected) await writeFile(join(source, name), data);

  const writer = await openLocalLibrary(directory, source);
  try {
    const start = performance.now();
    const id = await writer.queueCopy(selected);
    ms.admission = elapsed(start);
    const controller = new AbortController();
    let stopped;
    await assert.rejects(
      writer.resumeCopy(id, controller.signal, (done) => {
        if (done === stopAt) {
          stopped = performance.now();
          controller.abort();
        }
      }),
      { name: "AbortError" },
    );
    assert.ok(Number.isFinite(stopped));
    ms.stopToReturn = elapsed(stopped);
    assert.ok(writer.hasPendingCopy(id));
    assert.equal(writer.list().length, 0);
    const prepared = await writer.inventory();
    assert.equal(prepared.queued, images.length);
    assert.equal(prepared.staging, 0);
  } finally {
    writer.close();
  }

  const restart = performance.now();
  let progress = 0;
  let saved = 0;
  let inOrder = true;
  const result = await runQueuedCopies({ directory, source }, undefined, (event) => {
    if (event.state === "preparing") {
      if (++progress === 1) ms.firstProgress = elapsed(restart);
      inOrder &&= event.pages === progress && saved === 0;
    } else if (event.state === "saved") {
      saved++;
      inOrder &&= progress === selected.length && event.pages === progress;
    } else inOrder = false;
  });
  ms.workerRestartToExit = elapsed(restart);
  assert.equal(result.length, 1);
  assert.equal(result[0].pages, selected.length);
  assert.equal(progress, selected.length);
  assert.equal(saved, 1);
  assert.ok(inOrder);

  const reports = [];
  const errors = [];
  const ready = Promise.withResolvers();
  const initial = performance.now();
  const watcher = await watchFolder(
    directory,
    source,
    "copy",
    (report) => {
      reports.push(report);
      ready.resolve();
    },
    (error) => {
      errors.push(error);
      ready.reject(error);
    },
  );
  try {
    await ready.promise;
    ms.watchStartup = elapsed(initial);
    const repeat = performance.now();
    await watcher.rescan();
    ms.watchUnchanged = elapsed(repeat);
    assert.deepEqual(errors, []);
    assert.deepEqual(reports, [
      { saved: watched, failed: [], missing: [] },
      { saved: 0, failed: [], missing: [] },
    ]);
  } finally {
    await watcher.close();
  }

  await rename(source, source + "-away");
  const reader = await openLocalLibrary(directory);
  try {
    assert.deepEqual(reader.pendingCopies(), []);
    const rows = reader.list();
    assert.equal(rows.length, expected.size);
    const read = performance.now();
    for (const { revision, name } of rows) {
      assert.deepEqual(await reader.read(revision), expected.get(name));
      expected.delete(name);
    }
    ms.offlineReadback = elapsed(read);
    assert.equal(expected.size, 0);
    const inventory = await reader.verifyCopies();
    assert.equal(inventory.verified, images.length);
    assert.equal(inventory.unreferenced + inventory.missing + inventory.staging, 0);
    console.log(
      JSON.stringify({
        node: process.version,
        platform: process.platform,
        selected: selected.length,
        watched,
        stopAt,
        progress,
        saved,
        verifiedPaths: rows.length,
        verifiedObjects: inventory.verified,
        ms,
        peakRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  } finally {
    reader.close();
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
