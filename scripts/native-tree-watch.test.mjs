// Real CLI processes and filesystem events. Advance on reports instead of sleeps.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { watchFolder } from "../src/desktop/watch-folder.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { fixturePng } from "./fixture-png.mjs";

const command = fileURLToPath(new URL("native-import.mjs", import.meta.url));

async function observe(input, catalog, mode, run) {
  const args = ["--experimental-strip-types"];
  // Windows child.kill terminates immediately. Use IPC to dispatch the normal interrupt.
  if (process.platform === "win32")
    args.push(
      "--import",
      "data:text/javascript," +
        encodeURIComponent(
          'process.once("message",()=>{process.disconnect();process.emit("SIGINT")})',
        ),
    );
  const child = spawn(process.execPath, [...args, command, "watch-tree-" + mode, input, catalog], {
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    timeout: 45000,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  const rows = lines[Symbol.asyncIterator]();
  async function expect(expected) {
    for (;;) {
      const { done, value } = await rows.next();
      assert.ok(!done, "Watch ended before " + JSON.stringify(expected));
      assert.doesNotMatch(value, /private-|\.png|\.sqlite/i);
      const row = JSON.parse(value);
      if (isDeepStrictEqual(row, expected)) return;
      // Some platforms deliver extra hints. They must not create another revision.
      assert.equal(row.state, "scanned");
      assert.equal(row.saved, 0, "Unexpected extra committed pages");
    }
  }
  try {
    await run((saved, missing, failed = 0) => expect({ state: "scanned", saved, failed, missing }));
    if (process.platform === "win32") child.send("stop");
    else child.kill("SIGINT");
    await expect({ state: "stopped" });
    assert.deepEqual(await closed, [0, null]);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    assert.doesNotMatch(errors, /private-|\.png|\.sqlite/i);
  }
}

test("tree watch follows new chapters and retains offline copies through moves, deletion and restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-tree-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input"),
    catalog = join(root, "private-catalog");
  const book = join(input, "Volume 1"),
    chapter = join(book, "第2話"),
    moved = join(book, "第3話");
  const original = join(book, "1.png"),
    outside = join(root, "private-other");
  await mkdir(book, { recursive: true });
  await mkdir(catalog);
  await mkdir(outside);
  await writeFile(original, fixturePng(1));
  await writeFile(join(outside, "foreign.png"), fixturePng(9));
  await mkdir(join(book, ".hidden"));
  await writeFile(join(book, ".hidden", "cover.png"), fixturePng(8));
  await symlink(outside, join(book, "external"), "junction");
  if (process.platform !== "win32") await symlink(original, join(book, "alias.png"));
  const db = await openLocalLibrary(catalog, input);
  db.close();
  // Finish incoming files outside the source before publishing them.
  async function deliver(path, bytes) {
    const incoming = join(root, "incoming");
    await writeFile(incoming, bytes);
    await rename(incoming, path);
  }
  await observe(input, catalog, "copy", async (scan) => {
    await scan(1, 0);
    await mkdir(chapter);
    const page = join(chapter, "2.png");
    await deliver(page, "partial");
    await scan(0, 0, 1);
    await deliver(page, fixturePng(2));
    await scan(1, 0);
    await rename(chapter, moved);
    await scan(1, 1);
    await rm(join(moved, "2.png"));
    await scan(0, 2);
  });
  const offline = await openLocalLibrary(catalog);
  let retained;
  try {
    const entries = offline.list();
    assert.deepEqual(entries.map((row) => row.name).sort(), [
      "Volume 1/1.png",
      "Volume 1/第2話/2.png",
      "Volume 1/第3話/2.png",
    ]);
    for (const row of entries) {
      const first = row.name === "Volume 1/1.png";
      if (first) retained = row.revision;
      assert.equal(row.mode, "copy");
      assert.deepEqual(await offline.read(row.revision), fixturePng(first ? 1 : 2));
    }
  } finally {
    offline.close();
  }
  await observe(input, catalog, "reference", async (scan) => {
    await scan(0, 2);
    await deliver(original, fixturePng(3));
    await scan(1, 2);
  });
  const detached = await openLocalLibrary(catalog);
  try {
    const updated = detached.list().find((row) => row.name === "Volume 1/1.png");
    assert.equal(updated.mode, "reference");
    await assert.rejects(detached.read(updated.revision), /unavailable/i);
    assert.deepEqual(await detached.read(retained), fixturePng(1));
  } finally {
    detached.close();
  }
  // One missed arrival plus the changed reference should become local.
  await deliver(join(moved, "4.png"), fixturePng(4));
  await observe(input, catalog, "copy", (scan) => scan(2, 2));
  await rename(input, input + "-disconnected");
  const reopened = await openLocalLibrary(catalog);
  try {
    assert.equal(reopened.list().length, 4);
    assert.equal((await reopened.verifyCopies()).verified, 4);
    assert.deepEqual(await reopened.read(retained), fixturePng(1));
    assert.ok(reopened.list().every((row) => row.mode === "copy"));
    assert.deepEqual(await readdir(outside), ["foreign.png"]);
  } finally {
    reopened.close();
  }
});

test("tree CLI counts the root and refuses an over-limit scan before publishing any changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-tree-limit-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input"),
    catalog = join(root, "private-catalog");
  await mkdir(input);
  await mkdir(catalog);
  const original = join(input, "first.png");
  await writeFile(original, fixturePng(1));
  const db = await openLocalLibrary(catalog, input);
  db.close();
  for (let i = 0; i < 255; i++) await mkdir(join(input, String(i)));
  await observe(input, catalog, "copy", (scan) => scan(1, 0));
  await writeFile(original, fixturePng(2));
  const excess = join(input, "one-too-many");
  await mkdir(excess);
  await writeFile(join(excess, "last.png"), fixturePng(3));
  for (const action of ["watch-tree-copy", "watch-tree-reference"]) {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", command, action, input, catalog],
      {
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
        encoding: "utf8",
        timeout: 30000,
        killSignal: "SIGKILL",
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private-|\.png|\.sqlite/i);
  }
  const offline = await openLocalLibrary(catalog);
  try {
    assert.equal(offline.list().length, 1);
    assert.deepEqual(await offline.read(offline.list()[0].revision), fixturePng(1));
    const inventory = await offline.inventory();
    assert.equal(inventory.unreferenced + inventory.staging, 0);
  } finally {
    offline.close();
  }
  await rm(excess, { recursive: true });
  await observe(input, catalog, "copy", (scan) => scan(1, 0));
});

test("a nested watch cannot replace a newly queued copy with a reference", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-tree-queue-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input");
  const catalog = join(root, "private-catalog");
  const chapter = join(input, "Chapter");
  await mkdir(chapter, { recursive: true });
  await mkdir(catalog);
  const pages = ["Chapter/1.png", "Chapter/2.png"];
  for (const [i, name] of pages.entries()) await writeFile(join(input, name), fixturePng(i));
  const db = await openLocalLibrary(catalog, input);
  let watcher, id;
  // Admit the chapter on another connection after the watch enumerated
  // the folders but before the first reference is ready to publish.
  const original = fs.open;
  const hook = t.mock.method(fs, "open", async (...args) => {
    if (!id && String(args[0]).endsWith("1.png")) {
      hook.mock.restore();
      syncBuiltinESMExports();
      id = await db.queueCopy(pages);
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const errors = [],
      reports = [];
    watcher = await watchFolder(
      catalog,
      input,
      "reference",
      (row) => reports.push(row),
      (error) => errors.push(error),
      { existingOnly: true, tree: true },
    );
    await watcher.rescan();
    assert.ok(id);
    assert.deepEqual(db.list(), []);
    assert.deepEqual(reports, []);
    assert.match(errors[0].message, /pending copies/i);
    await watcher.close();
    for (const action of ["watch-tree-reference", "watch-tree-copy"]) {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", command, action, input, catalog],
        {
          env: { ...process.env, NODE_NO_WARNINGS: "1" },
          encoding: "utf8",
          timeout: 30000,
          killSignal: "SIGKILL",
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout + result.stderr, /private-|\.png|\.sqlite/i);
      assert.deepEqual(JSON.parse(result.stdout), {
        state: "blocked",
        pendingJobs: 1,
        pendingPages: 2,
      });
    }
    assert.equal(await db.resumeCopy(id), 2);
    assert.deepEqual(db.pendingCopies(), []);
    assert.deepEqual(
      db.list().map((row) => row.mode),
      ["copy", "copy"],
    );
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    await watcher?.close();
    db.close();
  }
});
