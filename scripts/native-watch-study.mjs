// Linux, Node 22.16. Disposable 1x1 pages isolate traversal and metadata costs.
import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { watchFolder } from "../src/desktop/watch-folder.ts";
import { openLocalLibrary } from "../src/desktop/local-library.ts";

function chunk(type, payload) {
  const data = Buffer.alloc(payload.length + 12);
  data.writeUInt32BE(payload.length);
  data.write(type, 4);
  payload.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}
function page(i) {
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000001000000010800000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.from([0, i]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const handles = () =>
  process.getActiveResourcesInfo().filter((name) => name === "FSEventWrap").length;
const initial = handles();
const root = await mkdtemp(join(tmpdir(), "vitrine-watch-study-"));
const input = join(root, "input"),
  catalog = join(root, "catalog");
const chapters = 12,
  pages = 20,
  swaps = 8;
async function fill(dir, chapter, first = chapter * pages) {
  await mkdir(dir);
  for (let n = 0; n < pages; n++)
    await writeFile(join(dir, n + ".png"), page(n === 0 ? first : chapter * pages + n));
}
try {
  await mkdir(input);
  await mkdir(catalog);
  for (let n = 0; n < chapters; n++) await fill(join(input, String(n)), n);
  const db = await openLocalLibrary(catalog, input);
  db.close();
  let pending = Promise.withResolvers();
  const events = [],
    samples = [],
    replacements = [],
    edits = [];
  async function observed(start, saved) {
    const timer = setTimeout(() => pending.reject(Error("No watch report")), 30000);
    try {
      const report = await pending.promise;
      const ms = Math.round(performance.now() - start);
      assert.deepEqual(report, { saved, failed: [], missing: [] });
      pending = Promise.withResolvers();
      await setImmediate();
      assert.equal(handles() - initial, chapters + 1);
      samples.push(handles() - initial);
      return ms;
    } finally {
      clearTimeout(timer);
    }
  }
  const start = performance.now();
  const watcher = await watchFolder(
    catalog,
    input,
    "copy",
    (event) => {
      events.push(event);
      pending.resolve(event);
    },
    (error) => pending.reject(error),
    { tree: true, existingOnly: true },
  );
  let startup, unchanged;
  try {
    startup = await observed(start, chapters * pages);
    unchanged = [];
    for (let n = 0; n < 3; n++) {
      const before = performance.now();
      await watcher.rescan();
      unchanged.push(await observed(before, 0));
    }
    const live = join(input, "4");
    for (let n = 0; n < swaps; n++) {
      const incoming = join(root, "next");
      await fill(incoming, 4, 240 + 2 * n);
      const before = performance.now();
      await rename(live, join(root, "retired-" + n));
      await rename(incoming, live);
      replacements.push(await observed(before, 1));
      // A write inside the replacement must reach its own native watch.
      const next = join(root, "new-page");
      await writeFile(next, page(241 + 2 * n));
      const edited = performance.now();
      await rename(next, join(live, "0.png"));
      edits.push(await observed(edited, 1));
    }
    const extraZero = events.filter((event) => event.saved === 0).length;
    assert.equal(events[0]?.saved, chapters * pages);
    assert.equal(events.filter((event) => event.saved === 1).length, swaps * 2);
    assert.ok(events.every((event) => event.failed.length === 0 && event.missing.length === 0));
    if (process.platform === "win32") assert.ok(extraZero >= 3);
    else assert.equal(events.length, 4 + swaps * 2);
  } finally {
    await watcher.close();
  }
  for (let i = 0; i < 10 && handles() !== initial; i++) await setImmediate();
  assert.equal(handles(), initial);
  const offline = await openLocalLibrary(catalog);
  try {
    assert.equal(offline.list().length, chapters * pages);
    const row = offline.list().find((entry) => entry.name === "4/0.png");
    assert.deepEqual(await offline.read(row.revision), page(255));
    assert.equal((await offline.verifyCopies()).verified, 256);
  } finally {
    offline.close();
  }
  console.log(
    JSON.stringify({
      images: chapters * pages,
      chapters,
      swaps,
      reports: events.length,
      watchMin: Math.min(...samples),
      watchMax: Math.max(...samples),
      afterClose: handles() - initial,
      verified: 256,
      ms: { startup, unchanged, replacements, edits },
      peakKiB: process.resourceUsage().maxRSS,
    }),
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
