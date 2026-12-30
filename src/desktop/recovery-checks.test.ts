import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "vitrine-closed-"));
  const root = join(home, "library"),
    input = join(home, "input"),
    dest = join(home, "snapshots");
  for (const dir of [root, input, dest]) await mkdir(dir);
  for (const name of ["a.png", "b.png"]) await writeFile(join(input, name), png);
  const writer = await openLocalLibrary(root, input);
  t.after(async () => {
    writer.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  await writer.ingest(["a.png"], "copy");
  await writer.queueCopy(["b.png"]);
  const saved = await writer.snapshot(dest);
  return { writer, root, home, dest, input, ...saved };
}

test("a detached physical copy needs its own saved digest and accepts cancellation on the last image", async (t) => {
  const { writer, home, dest, input, directory, catalogDigest } = await fixture(t);
  await writer.queueCopy(["a.png"]);
  const later = await writer.snapshot(dest);
  const moved = join(home, "Copy #20% 画像");
  await cp(directory, moved, { recursive: true });
  await rm(dest, { recursive: true });
  await rm(input, { recursive: true });
  let visited = 0;
  await assert.rejects(
    verifyRecoverySnapshot(moved, later.catalogDigest, {
      onVerified() {
        visited++;
      },
    }),
    /saved digest/,
  );
  assert.equal(visited, 0);
  const stop = new AbortController();
  await assert.rejects(
    verifyRecoverySnapshot(moved, catalogDigest, {
      signal: stop.signal,
      onVerified() {
        stop.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(await verifyRecoverySnapshot(moved, catalogDigest), {
    revisions: 1,
    references: 0,
    queued: 1,
    objects: 1,
  });
  assert.deepEqual((await readdir(moved)).sort(), ["catalog.sqlite", "objects"]);
});

test("detached verification rejects linked catalogs, object directories and leaves", async (t) => {
  const { home, directory, catalogDigest } = await fixture(t);
  const objects = join(directory, "objects");
  const [digest] = await readdir(objects);
  for (const path of [join(directory, "catalog.sqlite"), objects, join(objects, digest)]) {
    const away = join(home, "other");
    await rename(path, away);
    await symlink(away, path, path === objects ? "junction" : "file");
    await assert.rejects(
      verifyRecoverySnapshot(directory, catalogDigest),
      /invalid recovery|missing|unexpected/i,
    );
    await rm(path);
    await rename(away, path);
  }
  assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 1);
});

test("detached verification rejects a redirected parent of the selected snapshot", async (t) => {
  const { home, dest, directory, catalogDigest } = await fixture(t);
  const alias = join(home, "selected");
  const alternate = join(home, "alternate");
  const selected = join(alias, basename(directory));
  await symlink(dest, alias, "junction");
  await cp(dest, alternate, { recursive: true });
  const objects = join(alternate, basename(directory), "objects");
  await rm(join(objects, (await readdir(objects))[0]));
  assert.equal((await verifyRecoverySnapshot(selected, catalogDigest)).objects, 1);
  await assert.rejects(
    verifyRecoverySnapshot(selected, catalogDigest, {
      onVerified() {
        fs.unlinkSync(alias);
        fs.symlinkSync(alternate, alias, "junction");
      },
    }),
    /Snapshot directory changed/,
  );
  await assert.rejects(verifyRecoverySnapshot(selected, catalogDigest), /missing/);
});

test("detached verification notices files added during the final object recheck", async (t) => {
  const { directory, catalogDigest } = await fixture(t);
  const objects = join(directory, "objects");
  const file = join(objects, (await readdir(objects))[0]);
  const extra = join(objects, "keep");
  // Use a distinct initial timestamp even on coarse filesystems.
  fs.utimesSync(objects, 1000000000, 1000000000);
  const stat = fs.lstatSync;
  const hook = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof stat>) => {
    const info = stat(...args);
    if (args[0] === file) fs.writeFileSync(extra, "other writer", { flag: "wx" });
    return info;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(verifyRecoverySnapshot(directory, catalogDigest), /Snapshot changed/);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(extra, "utf8"), "other writer");
  await assert.rejects(verifyRecoverySnapshot(directory, catalogDigest), /Unexpected files/);
});

for (const [label, change] of [
  ["reference traversal", "UPDATE history SET name='../lost.png' WHERE mode='reference'"],
  ["reference with no bytes", "UPDATE history SET bytes=0 WHERE mode='reference'"],
  ["oversized reference", "UPDATE history SET bytes=33554433 WHERE mode='reference'"],
  ["impossible dimensions", "UPDATE history SET width=-1 WHERE mode='reference'"],
  ["oversized dimensions", "UPDATE history SET width=8000,height=8000 WHERE mode='reference'"],
  ["nonpositive revision", "UPDATE history SET revision=0 WHERE mode='reference'"],
  [
    "malformed reference encoding",
    "UPDATE history SET name=CAST(X'FF2E706E67' AS TEXT) WHERE mode='reference'",
  ],
  ["malformed queue encoding", "UPDATE copy_queue SET id=CAST(X'FF' AS TEXT)"],
  ["NUL in reference name", "UPDATE history SET name=name||char(0)||'x' WHERE mode='reference'"],
  ["NUL in managed digest", "UPDATE history SET digest=digest||char(0)||'x' WHERE mode='copy'"],
  ["NUL in storage mode", "UPDATE history SET mode=mode||char(0)||'x' WHERE mode='reference'"],
  [
    "overlong reference path",
    "UPDATE history SET name=replace(hex(zeroblob(131072)), '00', 'a/')||'1.png' WHERE mode='reference'",
  ],
  ["overlong queue path", "UPDATE copy_queue SET name=hex(zeroblob(262144))||'.png'"],
  ["overlong queue ID", "UPDATE copy_queue SET id=hex(zeroblob(262144))"],
  ["foreign prior", "UPDATE copy_queue SET prior=1"],
  ["missing prior", "UPDATE copy_queue SET prior=500"],
  ["invalid path", "UPDATE copy_queue SET name='../unknown.png'"],
  ["truncated path", "UPDATE copy_queue SET name=name||char(0)||'alias'"],
  ["truncated ID", "UPDATE copy_queue SET id=id||char(0)||'alias'"],
  ["truncated digest", "UPDATE copy_queue SET digest=digest||char(0)||'alias'"],
  ["empty ID", "UPDATE copy_queue SET id=''"],
  [
    "oversized job",
    `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4097)
 INSERT INTO copy_queue SELECT 'test',i||'.png',printf('%064x',i),NULL FROM n`,
  ],
]) {
  test("a byte-matched catalog still rejects " + label, async (t) => {
    const { writer, home, root, dest, input } = await fixture(t);
    const history = change.startsWith("UPDATE history");
    if (history) {
      await writer.ingest(["b.png"], "reference");
      await rm(input, { recursive: true });
    }
    const catalog = join(root, "catalog.sqlite");
    const db = new DatabaseSync(catalog);
    try {
      db.exec(change);
    } finally {
      db.close();
    }
    const detached = join(home, "damaged");
    // Reproduce an older host's byte-exact SQLite backup of invalid metadata.
    const source = new DatabaseSync(catalog, { readOnly: true });
    try {
      await mkdir(detached);
      await backup(source, join(detached, "catalog.sqlite"));
      await cp(join(root, "objects"), join(detached, "objects"), { recursive: true });
    } finally {
      source.close();
    }
    const digest = createHash("sha256")
      .update(await readFile(join(detached, "catalog.sqlite")))
      .digest("hex");
    const expected = history ? /snapshot revision/i : /snapshot queue/i;
    await assert.rejects(verifyRecoverySnapshot(detached, digest), expected);
    await assert.rejects(writer.snapshot(dest), expected);
  });
}

test("offline queue validation yields and allows superseded prior revisions and independent jobs", async (t) => {
  const { writer, root, input, dest } = await fixture(t);
  await writer.queueCopy(["a.png"]);
  await writeFile(join(input, "a.png"), Buffer.concat([png, Buffer.from("changed")]));
  await writer.ingest(["a.png"], "copy");
  const db = new DatabaseSync(join(root, "catalog.sqlite"));
  try {
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4096)
      INSERT INTO copy_queue SELECT 'test',i||'.png',printf('%064x',i),NULL FROM n`);
  } finally {
    db.close();
  }
  await rm(input, { recursive: true });
  const { directory, catalogDigest } = await writer.snapshot(dest);
  const stop = new AbortController();
  const prepare = DatabaseSync.prototype.prepare;
  const hook = t.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      if (/FROM copy_queue AS q/i.test(sql)) setImmediate(() => stop.abort());
      return prepare.call(this, sql);
    },
  );
  try {
    await assert.rejects(
      verifyRecoverySnapshot(directory, catalogDigest, { signal: stop.signal }),
      { name: "AbortError" },
    );
  } finally {
    hook.mock.restore();
  }
  assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).queued, 4098);
});

test("large Unicode metadata survives detached verification without the original volume", async (t) => {
  const { writer, root, input, dest } = await fixture(t);
  await writer.ingest(["b.png"], "reference");
  const name = ("絵".repeat(80) + "/").repeat(397) + "原稿📚.png";
  assert.ok(Buffer.byteLength(name) > 65536 && name.length < 32767);
  const catalog = new DatabaseSync(join(root, "catalog.sqlite"));
  try {
    catalog.prepare("UPDATE history SET name=? WHERE mode='reference'").run(name);
    catalog.prepare("UPDATE copy_queue SET name=?, id='legacy'").run(name);
  } finally {
    catalog.close();
  }
  await rm(input, { recursive: true });
  const { directory, catalogDigest } = await writer.snapshot(dest);
  assert.deepEqual(await verifyRecoverySnapshot(directory, catalogDigest), {
    revisions: 2,
    references: 1,
    queued: 1,
    objects: 1,
  });
});
