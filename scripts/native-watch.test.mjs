import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";
import { watchFolder } from "../src/desktop/watch-folder.ts";
import { fixturePng } from "./fixture-png.mjs";

const command = fileURLToPath(new URL("native-import.mjs", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-watch-admission-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input");
  const catalog = join(root, "private-catalog");
  const nested = join(input, "chapter");
  await mkdir(nested, { recursive: true });
  await mkdir(catalog);
  await writeFile(join(input, "a.png"), fixturePng(1));
  await writeFile(join(nested, "b.png"), fixturePng(2));
  function run(action, status = 1) {
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", command, action, input, catalog],
      {
        encoding: "utf8",
        timeout: 30000,
        killSignal: "SIGKILL",
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    assert.ifError(r.error);
    assert.equal(r.status, status, action + " " + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /private-|\.png|\.sqlite/i);
    return r.stdout && JSON.parse(r.stdout);
  }
  function rejectWatch() {
    assert.equal(run("watch-copy"), "");
    assert.equal(run("watch-reference"), "");
    assert.equal(run("watch-tree-copy"), "");
    assert.equal(run("watch-tree-reference"), "");
  }
  return { root, input, catalog, nested, run, rejectWatch };
}

test("watch commands cannot initialize an empty folder or migrate an unbound catalog", async (t) => {
  const { input, catalog, run, rejectWatch } = await fixture(t);
  rejectWatch();
  assert.deepEqual(await readdir(catalog), []);
  const library = await openLocalLibrary(catalog, input);
  library.close();
  const file = join(catalog, "catalog.sqlite");
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec("DROP TABLE source_binding; PRAGMA user_version=1");
  } finally {
    legacy.close();
  }
  const before = await readFile(file);
  rejectWatch();
  assert.equal(run("check-source"), "");
  assert.deepEqual(await readFile(file), before);
});

test("linked checks reject substituted roots and nested junctions, then recover both pages", async (t) => {
  const { input, catalog, nested, run, rejectWatch } = await fixture(t);
  const library = await openLocalLibrary(catalog, input);
  try {
    await library.ingest(["a.png", "chapter/b.png"], "reference");
  } finally {
    library.close();
  }
  await rename(input, input + "-original");
  await mkdir(input);
  await writeFile(join(input, "a.png"), fixturePng(1));
  rejectWatch();
  assert.equal(run("check-source"), "");
  await rename(input, input + "-replacement");
  await rename(input + "-original", input);

  // A junction resolves to the exact original bytes, but outside the approved tree.
  const moved = input + "-detached";
  await rename(nested, moved);
  const partial = { state: "references", checked: 1, unavailable: 1 };
  assert.deepEqual(run("check-source"), partial);
  await symlink(moved, nested, "junction");
  assert.deepEqual(run("check-source"), partial);
  await rm(nested);
  await rename(moved, nested);
  assert.deepEqual(run("check-source", 0), { state: "references", checked: 2, unavailable: 0 });
});

test("watch reordering preserves the page while a recovery snapshot tracks separate progress", async (t) => {
  const { root, input, catalog } = await fixture(t);
  const db = await openLocalLibrary(catalog, input);
  const errors = [];
  let watcher;
  async function read(dir, ordinal, status, expected, save = false) {
    const book = await openResumableBook(dir);
    try {
      assert.deepEqual(book.resume(), status === "ready" ? { status, ordinal } : { status });
      assert.deepEqual((await book.read(ordinal)).bytes, expected);
      assert.equal(Boolean(book.transferPosition()), status === "ready");
      if (save) book.remember(ordinal);
    } finally {
      book.close();
    }
  }

  try {
    watcher = await watchFolder(
      catalog,
      input,
      "copy",
      () => {},
      (error) => errors.push(error),
      {
        existingOnly: true,
      },
    );
    const first = fixturePng(1);
    await watcher.rescan();
    await read(catalog, 1, "none", first, true);
    const marker = join(catalog, ".vitrine-resume-v1");
    const original = await readFile(marker);
    await writeFile(join(input, "0.png"), fixturePng(0));
    await watcher.rescan();
    await read(catalog, 2, "ready", first);

    const snap = await db.snapshot(root);
    const replacement = fixturePng(3);
    await writeFile(join(input, "a.png"), replacement);
    await watcher.rescan();
    assert.deepEqual(errors, []);
    // The replaced page no longer matches the saved revision.
    await assert.rejects(read(catalog, 2, "unavailable", replacement, true), /Could not save/);
    await read(catalog, 2, "unavailable", replacement);
    await read(snap.directory, 2, "none", first, true);
    await read(snap.directory, 2, "ready", first);
    assert.equal((await verifyRecoverySnapshot(snap.directory, snap.catalogDigest)).objects, 2);
    assert.deepEqual(await readFile(marker), original);
  } finally {
    await watcher?.close();
    db.close();
  }
});
