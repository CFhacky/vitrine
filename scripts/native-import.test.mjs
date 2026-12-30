import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decodeBackup } from "../src/lib/backup.ts";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { fixturePng } from "./fixture-png.mjs";

const command = fileURLToPath(new URL("native-import.mjs", import.meta.url));

test("separate desktop processes stage, resume, detach and transfer a private folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-private-drill-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-scans");
  const catalog = join(root, "private-storage");
  const destination = join(root, "private-output.vitrine");
  function run(status, ...args) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", command, ...args], {
      timeout: 30000,
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /private-|\.png|\.sqlite|[A-Z]:\\/i);
    assert.equal(result.status, status, result.stderr);
    return result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((row) => JSON.parse(row));
  }
  await mkdir(input);
  const chapter = join(input, "Chapter 02");
  await mkdir(chapter);
  const first = fixturePng(2),
    second = fixturePng(10);
  await writeFile(join(chapter, "10.png"), second);
  await writeFile(join(chapter, "2.png"), first);
  await writeFile(join(input, "readme.txt"), "ignored");
  run(1, "stage", input, join(chapter, "nested-catalog"));
  assert.equal((await readdir(chapter)).length, 2);
  assert.deepEqual(run(0, "stage", input, catalog), [{ state: "queued", pages: 2, ignored: 1 }]);
  run(1, "stage", input, catalog);
  run(1, "resume", root, catalog);
  await writeFile(join(chapter, "10.png"), first);
  assert.equal(run(1, "resume", input, catalog).at(-1).pending, 1);
  const [paused] = run(0, "check", catalog);
  assert.equal(paused.pending, 2);
  assert.equal(paused.verified, 0);
  run(1, "transfer", catalog, destination, "Fixture");
  await writeFile(join(chapter, "10.png"), second);
  assert.equal(run(0, "resume", input, catalog).at(-1).saved, 2);
  assert.equal(run(0, "resume", input, catalog).at(-1).saved, 0);
  await rename(input, input + "-absent");
  const [check] = run(0, "check", catalog);
  assert.equal(check.verified, 2);
  assert.equal(check.pending, 0);
  const [receipt] = run(0, "snapshot", catalog, root);
  const snapshot = join(root, receipt.folder);
  assert.equal((await verifyRecoverySnapshot(snapshot, receipt.catalogDigest)).objects, 2);
  run(0, "transfer", catalog, destination, "Fixture");
  const archived = await readFile(destination);
  const { pages } = await decodeBackup(new Blob([archived]));
  assert.equal(pages.length, 2);
  for (const [i, expected] of [first, second].entries())
    assert.deepEqual(Buffer.from(await pages[i].blob.arrayBuffer()), expected);
  run(1, "transfer", catalog, destination, "Other");
  assert.deepEqual(await readFile(destination), archived);
  assert.ok(!(await readdir(root)).some((name) => name.startsWith(".vitrine-export-")));
  const objects = join(catalog, "objects");
  await writeFile(join(objects, (await readdir(objects))[0]), first.subarray(0, 10));
  assert.equal(run(1, "check", catalog)[0].managedIntact, false);
  assert.equal((await verifyRecoverySnapshot(snapshot, receipt.catalogDigest)).objects, 2);
});

test("a blocked worker reports the untouched jobs and pages, then drains them on retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-queue-counts-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(root, "private-input");
  const directory = join(root, "private-catalog");
  await mkdir(input);
  await mkdir(directory);
  const pages = ["a.png", "b.png", "c.png"];
  const image = fixturePng(3);
  for (const name of pages) await writeFile(join(input, name), image);
  const db = await openLocalLibrary(directory, input);
  try {
    await db.queueCopy(pages.slice(0, 1));
    await db.queueCopy(pages.slice(1));
  } finally {
    db.close();
  }
  function run(status, ...args) {
    const proc = spawnSync(process.execPath, ["--experimental-strip-types", command, ...args], {
      timeout: 30000,
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, status, proc.stderr);
    assert.doesNotMatch(proc.stdout + proc.stderr, /private-|\.png|\.sqlite/i);
    return proc.stdout.trim().split("\n").map((row) => JSON.parse(row));
  }
  const peer = new DatabaseSync(join(directory, "catalog.sqlite"));
  try {
    peer.exec("BEGIN IMMEDIATE");
    const result = run(1, "resume", input, directory);
    assert.equal(result.at(-2).blockedBy, "catalog");
    assert.equal(result.at(-1).pending, 2);
    assert.equal(result.at(-1).pendingJobs, 2);
    assert.equal(result.at(-1).pendingPages, 3);
  } finally {
    peer.close();
  }
  const [check] = run(0, "check", directory);
  assert.equal(check.pending, 3);
  assert.equal(check.pendingJobs, 2);
  assert.equal(check.pendingPages, 3);
  const saved = run(0, "resume", input, directory).at(-1);
  assert.equal(saved.saved, 3);
  assert.equal(saved.pendingJobs, 0);
  assert.equal(saved.pendingPages, 0);
});
