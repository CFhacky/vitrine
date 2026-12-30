import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openLocalLibrary } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const changed = Buffer.concat([png, Buffer.from("second")]);
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-schema-"));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = join(dir, "managed"),
    source = join(dir, "source");
  await mkdir(root);
  await mkdir(source);
  await writeFile(join(source, "a.png"), png);
  await writeFile(join(source, "b.png"), png);
  const db = await openLocalLibrary(root, source);
  try {
    await db.ingest(["a.png", "b.png"], "copy");
    await writeFile(join(source, "a.png"), changed);
    await db.ingest(["a.png"], "copy");
  } finally {
    db.close();
  }
  function alter(sql: string) {
    const edit = new DatabaseSync(join(root, "catalog.sqlite"));
    try {
      edit.exec(sql);
    } finally {
      edit.close();
    }
  }
  return { root, source, dir, alter, cleanup: (fn: () => unknown) => closers.push(fn) };
}

test("a failed snapshot upgrade rolls back v1 binding and preserves all same-name revisions for retry", async (t) => {
  const { root, source, dir, alter, cleanup } = await fixture(t);
  alter("DROP TABLE source_binding; PRAGMA user_version=1");
  const offline = await openLocalLibrary(root);
  cleanup(() => offline.close());
  const { directory } = await offline.snapshot(dir);
  const exec = DatabaseSync.prototype.exec;
  const fault = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (sql.includes("user_version=2")) throw Error("Interrupted migration");
      return exec.call(this, sql);
    },
  );
  await assert.rejects(openLocalLibrary(directory, source), /Interrupted migration/);
  fault.mock.restore();
  const view = new DatabaseSync(join(directory, "catalog.sqlite"), { readOnly: true });
  try {
    assert.equal(view.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.equal(
      view.prepare("SELECT 1 FROM sqlite_schema WHERE name='source_binding'").get(),
      undefined,
    );
  } finally {
    view.close();
  }
  const retry = await openLocalLibrary(directory, source);
  cleanup(() => retry.close());
  for (const db of [offline, retry]) {
    assert.deepEqual(
      db.list().map((r) => [r.name, r.revision]),
      [
        ["a.png", 3],
        ["b.png", 2],
      ],
    );
    assert.deepEqual(await db.read(1), png);
    assert.deepEqual(await db.read(3), changed);
  }
});

test("a history lookalike with ambiguous revision IDs cannot be read or migrated", async (t) => {
  const { root, source, alter } = await fixture(t);
  alter(`DROP TABLE source_binding;
 PRAGMA user_version=1;
 ALTER TABLE history RENAME TO records;
 CREATE TABLE history(revision INTEGER NOT NULL,name TEXT NOT NULL,digest TEXT NOT NULL,mode TEXT NOT NULL,bytes INTEGER NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL) STRICT;
 INSERT INTO history SELECT 1,name,digest,mode,bytes,width,height FROM records;`);
  for (const input of [undefined, source]) {
    await assert.rejects(
      openLocalLibrary(root, input).then((db) => db.close()),
      /catalog schema/,
    );
  }
});

test("historical duplicate names select the latest exact path even under a case-folding column", async (t) => {
  const { root, alter, cleanup } = await fixture(t);
  alter(`ALTER TABLE history RENAME TO records;
    CREATE TABLE history (
      revision INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL,
      digest TEXT NOT NULL, mode TEXT NOT NULL, bytes INTEGER NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL
    ) STRICT;
    INSERT INTO history
    SELECT revision, CASE name WHEN 'b.png' THEN 'A.png' ELSE name END, digest,mode,bytes,width,height FROM records;`);
  const db = await openLocalLibrary(root);
  cleanup(() => db.close());
  const list = db.list();
  assert.deepEqual(
    list.map((r) => [r.name, r.revision]),
    [
      ["A.png", 2],
      ["a.png", 3],
    ],
  );
  assert.ok(db.isCurrentCopy("A.png", 2, String(list[0].digest)));
  assert.deepEqual(await db.read(2), png);
  assert.deepEqual(await db.read(3), changed);
});

for (const variant of ["missing key", "folded IDs", "view"]) {
  test(
    "queue with " + variant + " allows managed reads but refuses queue operations and snapshots",
    async (t) => {
      const { root, dir, source, alter, cleanup } = await fixture(t);
      const connected = await openLocalLibrary(root, source);
      cleanup(() => connected.close());
      alter(
        variant === "view"
          ? "CREATE VIEW copy_queue AS SELECT 'x' AS id, name,digest,revision AS prior FROM history"
          : `
 CREATE TABLE copy_queue(id TEXT ${variant === "folded IDs" ? "COLLATE NOCASE" : ""} NOT NULL,name TEXT NOT NULL,digest TEXT NOT NULL,prior INTEGER${variant === "folded IDs" ? ", PRIMARY KEY(id,name)" : ""}) STRICT;
 INSERT INTO copy_queue SELECT 'x',name,digest,revision FROM history WHERE revision=3;
 INSERT INTO copy_queue SELECT 'X',name,digest,revision FROM history WHERE revision=2;`,
      );
      const offline = await openLocalLibrary(root);
      cleanup(() => offline.close());
      assert.deepEqual(await offline.read(1), png);
      assert.throws(() => offline.pendingCopies(), /queue schema/i);
      assert.throws(() => connected.cancelCopy("x"), /queue schema/i);
      await assert.rejects(connected.resumeCopy("x"), /queue schema/i);
      await assert.rejects(connected.queueCopy(["b.png"]), /queue schema/i);
      await assert.rejects(connected.snapshot(dir), /queue schema/i);
      await assert.rejects(
        openLocalLibrary(root, source, "resume").then((db) => db.close()),
        /queue schema/i,
      );
    },
  );
}
