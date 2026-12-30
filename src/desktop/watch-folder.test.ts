import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, writeFile, rm, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openLocalLibrary } from "./local-library.ts";
import { watchFolder, type ScanResult } from "./watch-folder.ts";

test("watched input reconciles a rename and missed changes across restart, retaining missing originals", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-watch-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const output = join(root, "out"),
    source = join(root, "input");
  await mkdir(source);
  await mkdir(output);
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const reports: ScanResult[] = [],
    errors: unknown[] = [];
  const open = () =>
    watchFolder(
      output,
      source,
      "copy",
      (r) => reports.push(r),
      (e) => errors.push(e),
    );
  const active = await open();
  try {
    await active.rescan();
    reports.length = 0;
    await writeFile(join(source, ".incoming"), bytes);
    await rename(join(source, ".incoming"), join(source, "a.png"));
    const deadline = Date.now() + 6000;
    while (!reports.some((r) => r.saved === 1) && Date.now() < deadline) await delay(50);
    assert.ok(
      reports.some((r) => r.saved === 1),
      "native file event was not reconciled",
    );
    await Promise.all([active.rescan(), active.rescan()]);
    assert.equal(
      reports.reduce((sum, r) => sum + r.saved, 0),
      1,
    );
  } finally {
    await active.close();
  }
  await unlink(join(source, "a.png"));
  await writeFile(join(source, "b.png"), bytes);
  await writeFile(join(source, "bad.png"), "broken");
  reports.length = 0;
  const next = await open();
  try {
    await next.rescan();
  } finally {
    await next.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(reports[0], { saved: 1, failed: ["bad.png"], missing: ["a.png"] });
  const db = await openLocalLibrary(output, source);
  try {
    assert.equal(db.list().length, 2);
    assert.deepEqual(await db.read(1), bytes);
  } finally {
    db.close();
  }
});
