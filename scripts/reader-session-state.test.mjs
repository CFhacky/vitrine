// node --experimental-strip-types --test scripts/reader-session-state.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";
import { fixturePng } from "./fixture-png.mjs";
import { prepareReaderSession } from "./reader-session.mjs";

async function detached(t, linked = ["1.png"]) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-session-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(root, "source");
  const catalog = join(root, "catalog");
  await mkdir(source);
  await mkdir(catalog);
  for (const i of [1, 2, 3]) await writeFile(join(source, i + ".png"), fixturePng(i));
  const writer = await openLocalLibrary(catalog, source);
  let snapshot;
  try {
    await writer.ingest(["1.png", "2.png", "3.png"], "copy");
    await writer.ingest(linked, "reference");
    snapshot = await writer.snapshot(root);
  } finally {
    writer.close();
  }
  await rm(source, { recursive: true });
  await rm(catalog, { recursive: true });
  const moved = join(root, "移動した本 #2");
  await rename(snapshot.directory, moved);
  return { root, moved, digest: snapshot.catalogDigest };
}

async function openIn(state) {
  return openResumableBook(join(state, "recovered"));
}

test("independent previews of a relocated snapshot never share a saved reading position", async (t) => {
  const { root, moved, digest } = await detached(t);
  const marker = join(moved, ".vitrine-resume-v1");
  await writeFile(marker, "unrelated marker");
  const first = await mkdtemp(join(root, "first "));
  const second = await mkdtemp(join(root, "second "));
  await Promise.all([first, second].map((state) => prepareReaderSession(moved, digest, state)));
  for (const [state, page] of [
    [first, 3],
    [second, 2],
  ]) {
    assert.equal(await readFile(join(state, "catalog-digest"), "utf8"), digest);
    const book = await openIn(state);
    try {
      assert.deepEqual(book.resume(), { status: "none" });
      assert.deepEqual(
        book.pages.map((p) => p.requiresSource),
        [true, false, false],
      );
      await assert.rejects(book.read(1), /Reconnect/);
      assert.deepEqual((await book.read(page)).bytes, fixturePng(page));
      book.remember(page);
    } finally {
      book.close();
    }
  }
  await rm(second, { recursive: true });
  const reopened = await openIn(first);
  try {
    assert.deepEqual(reopened.resume(), { status: "ready", ordinal: 3 });
  } finally {
    reopened.close();
  }
  assert.equal(await readFile(marker, "utf8"), "unrelated marker");
  assert.deepEqual((await readdir(moved)).sort(), [
    ".vitrine-resume-v1",
    "catalog.sqlite",
    "objects",
  ]);
  assert.equal((await verifyRecoverySnapshot(moved, digest)).objects, 3);
});

test("nested state, reuse and a missing original cannot publish a new session", async (t) => {
  const { root, moved, digest } = await detached(t);
  await assert.rejects(prepareReaderSession(moved, digest, join(moved, "objects")), /separate/);
  const state = await mkdtemp(join(root, "state "));
  await prepareReaderSession(moved, digest, state);
  await assert.rejects(prepareReaderSession(moved, digest, state), { code: "EEXIST" });
  const objects = join(moved, "objects");
  await rm(join(objects, createHash("sha256").update(fixturePng(3)).digest("hex")));
  const retry = await mkdtemp(join(root, "retry "));
  await assert.rejects(prepareReaderSession(moved, digest, retry), /missing/i);
  assert.deepEqual(await readdir(retry), []);
  const prior = await openIn(state);
  try {
    for (const i of [2, 3]) assert.deepEqual((await prior.read(i)).bytes, fixturePng(i));
  } finally {
    prior.close();
  }
});

test("a read-only archive with only historical copies is recoverable but cannot start a preview", async (t) => {
  const { root, moved, digest } = await detached(t, ["1.png", "2.png", "3.png"]);
  const state = await mkdtemp(join(root, "state "));
  const catalog = join(moved, "catalog.sqlite");
  const expected = { revisions: 6, references: 3, queued: 0, objects: 3 };
  if (process.platform !== "win32") {
    await chmod(catalog, 0o444);
    await chmod(moved, 0o555);
  }
  try {
    assert.deepEqual(await verifyRecoverySnapshot(moved, digest), expected);
    await assert.rejects(prepareReaderSession(moved, digest, state), /no current managed pages/i);
    assert.deepEqual(await readdir(state), []);
    assert.deepEqual((await readdir(moved)).sort(), ["catalog.sqlite", "objects"]);
    assert.deepEqual(await verifyRecoverySnapshot(moved, digest), expected);
  } finally {
    if (process.platform !== "win32") await chmod(moved, 0o700);
  }
});
