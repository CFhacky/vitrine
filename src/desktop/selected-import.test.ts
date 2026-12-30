import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile, open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32, posix } from "node:path";
import test, { type TestContext } from "node:test";
import { openLocalLibrary, selectionPaths } from "./local-library.ts";

const first = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const second = Buffer.concat([first, Buffer.from("second")]);
const paths = ["章📖/一/絵.png", "章📖/二/絵.png"];

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vitrine-pages-"));
  const root = join(dir, "library");
  const source = join(dir, "input");
  await mkdir(root);
  for (const [i, name] of paths.entries()) {
    const file = join(source, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, i ? second : first);
  }
  const db = await openLocalLibrary(root, source);
  t.after(() => db.close());
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return { db, root, last: join(source, paths[1]) };
}

for (const mode of ["copy", "reference"] as const) {
  test(mode + " rejects a later selected page replaced after processing begins", async (t) => {
    const { db, last } = await fixture(t);
    await assert.rejects(
      db.ingest(paths, mode, undefined, (done) => {
        if (done === 1) {
          renameSync(last, last + ".old");
          writeFileSync(last, first);
        }
      }),
      /changed/i,
    );
    assert.deepEqual(db.list(), []);
    await rm(last);
    renameSync(last + ".old", last);
    assert.equal(await db.ingest(paths, mode), 2);
    assert.deepEqual(await db.read(1), first);
    assert.deepEqual(await db.read(2), second);
    assert.deepEqual(
      db
        .list()
        .map((row) => row.name)
        .sort(),
      paths.slice().sort(),
    );
  });
}

test("an absent nested selection leaves no earlier objects and permits retry", async (t) => {
  const { db, root, last } = await fixture(t);
  await rm(last);
  await assert.rejects(db.ingest(paths, "copy"), /ENOENT/);
  assert.deepEqual(db.list(), []);
  assert.deepEqual(await readdir(join(root, "objects")), []);
  await writeFile(last, second);
  assert.equal(await db.resumeCopy(await db.queueCopy(paths)), 2);
  assert.deepEqual(await db.read(2), second);
});

test("Windows picker paths retain Unicode and detect aliases before catalog access", () => {
  const windows = paths.map((path) => path.replaceAll("/", "\\"));
  assert.deepEqual(selectionPaths(windows, win32.sep), paths);
  assert.throws(() => selectionPaths([windows[0], paths[0]], win32.sep), /invalid batch/i);
  assert.throws(() => selectionPaths(windows, posix.sep), /relative/i);
  for (const unsafe of ["..\\a.png", "C:\\a.png", "\\\\host\\a.png", "\ud800.png", "a\\.\\b.png"]) {
    assert.throws(() => selectionPaths([unsafe], win32.sep), /relative/i);
  }
});

test("queue admission stops before reading a replaced later page", async (t) => {
  const { db, last } = await fixture(t);
  const probe = await open(last, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const read = prototype.read;
  const hook = t.mock.method(
    prototype,
    "read",
    async function (this: FileHandle, ...args: unknown[]) {
      const result = await Reflect.apply(read, this, args);
      if (hook.mock.callCount() === 1) {
        renameSync(last, last + ".old");
        writeFileSync(last, first);
      }
      return result;
    },
  );
  await assert.rejects(db.queueCopy(paths), /changed/i);
  assert.equal(hook.mock.callCount(), 1);
  assert.deepEqual(db.pendingCopies(), []);
});
