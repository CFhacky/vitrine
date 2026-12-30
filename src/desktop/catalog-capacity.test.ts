import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";
import { storageFailure } from "./storage-failure.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-full-"));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const source = join(root, "input"),
    store = join(root, "store"),
    backups = join(root, "recovery");
  for (const path of [source, store, backups]) await mkdir(path);
  const a = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const b = Buffer.concat([a, Buffer.from([1])]);
  await writeFile(join(source, "a.png"), a);
  await writeFile(join(source, "b.png"), b);

  // max_page_count belongs to one connection. Capture only the fixture's
  // handle. SQLite performs all actual writes, including the failing one.
  const hook = t.mock.method(DatabaseSync.prototype, "exec", { times: 1 });
  const writer = await openLocalLibrary(store, source);
  closers.push(() => {
    try {
      writer.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ERR_INVALID_STATE") throw error;
    }
  });
  const handle = hook.mock.calls[0].this as DatabaseSync;
  hook.mock.restore();
  await writer.ingest(["a.png"], "copy");
  return { writer, handle, store, source, backups, a, b };
}

function capAtCurrentSize(handle: DatabaseSync) {
  const pages = Number(handle.prepare("PRAGMA page_count").get()?.page_count);
  const limit = Number(handle.prepare("PRAGMA max_page_count").get()?.max_page_count);
  handle.exec(`PRAGMA max_page_count=${pages}`);
  return { pages, restore: () => handle.exec(`PRAGMA max_page_count=${limit}`) };
}

test("queue admission reports SQLite capacity and can retry without partial entries", async (t) => {
  const { writer, handle } = await fixture(t);
  const { restore } = capAtCurrentSize(handle);
  await assert.rejects(
    writer.queueCopy(["b.png"]),
    (error) => storageFailure(error) === "capacity",
  );
  assert.deepEqual(writer.pendingCopies(), []);
  assert.equal(handle.isTransaction, false);
  restore();
  assert.ok(writer.hasPendingCopy(await writer.queueCopy(["b.png"])));
});

test("inserting into an existing full queue preserves earlier requests", async (t) => {
  const { writer, handle } = await fixture(t);
  const first = await writer.queueCopy(["a.png"]);
  const { restore } = capAtCurrentSize(handle);
  const accepted = [first];
  await assert.rejects(
    async () => {
      for (let i = 0; i < 1024; i++) accepted.push(await writer.queueCopy(["b.png"]));
    },
    (error) => storageFailure(error) === "capacity",
  );
  assert.deepEqual(
    writer.pendingCopies().map((row) => row.id),
    accepted,
  );
  restore();
  assert.ok(writer.hasPendingCopy(await writer.queueCopy(["b.png"])));
});

test("full SQLite storage during source binding preserves a readable v1 catalog for retry", async (t) => {
  const { writer, store, source, handle, a } = await fixture(t);
  try {
    handle.exec("DROP TABLE source_binding; PRAGMA user_version=1; VACUUM");
  } finally {
    writer.close();
  }
  const exec = DatabaseSync.prototype.exec;
  const hook = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") capAtCurrentSize(this);
      return exec.call(this, sql);
    },
  );
  try {
    await assert.rejects(
      openLocalLibrary(store, source).then((db) => db.close()),
      (error) => storageFailure(error) === "capacity",
    );
  } finally {
    hook.mock.restore();
  }
  const offline = await openLocalLibrary(store);
  try {
    assert.deepEqual(await offline.read(1), a);
  } finally {
    offline.close();
  }
  const connected = await openLocalLibrary(store, source);
  try {
    assert.deepEqual(await connected.read(1), a);
  } finally {
    connected.close();
  }
});

test("SQLite capacity failure after consuming a queue entry retains the request and earlier recovery copy", async (t) => {
  const { writer, handle, backups, a, b } = await fixture(t);
  const job = await writer.queueCopy(["b.png"]);
  const prior = await writer.snapshot(backups);

  const { pages, restore } = capAtCurrentSize(handle);
  // Fill only the spare space on the existing leaf, with a same-size row.
  // A single pending job lives on its root page, freed by neither deletion
  // nor rollback. The next history INSERT must allocate a page.
  const fill = handle.prepare(`INSERT INTO history(name,digest,mode,bytes,width,height)
    SELECT name,digest,mode,bytes,width,height FROM history WHERE revision=1`);
  assert.throws(
    () => {
      for (let n = 0; n < 1024; n++) fill.run();
    },
    (error) => storageFailure(error) === "capacity",
  );
  const before = writer.list();
  const failed = await writer.resumeCopy(job).then(
    () => null,
    (e: unknown) => e,
  );
  t.diagnostic(
    JSON.stringify({
      pages,
      category: storageFailure(failed),
      errcode: (failed as { errcode?: number })?.errcode,
      transaction: handle.isTransaction,
    }),
  );
  assert.equal(handle.isTransaction, false);
  assert.deepEqual(writer.list(), before);
  assert.ok(writer.hasPendingCopy(job));
  assert.equal((await writer.inventory()).queued, 1);
  restore();
  assert.equal(await writer.resumeCopy(job), 1);
  const retried = await writer.snapshot(backups);
  for (const [checkpoint, waiting] of [
    [prior, true],
    [retried, false],
  ] as const) {
    const detached = await verifyRecoverySnapshot(checkpoint.directory, checkpoint.catalogDigest);
    assert.equal(detached.objects, waiting ? 1 : 2);
    assert.equal(detached.queued, waiting ? 1 : 0);
    const offline = await openLocalLibrary(checkpoint.directory);
    try {
      assert.equal(offline.hasPendingCopy(job), waiting);
      assert.equal((await offline.verifyCopies()).verified, waiting ? 1 : 2);
      assert.deepEqual(await offline.read(1), a);
      if (!waiting) assert.deepEqual(await offline.read(Number(offline.list()[1].revision)), b);
    } finally {
      offline.close();
    }
  }
  assert.equal(storageFailure(failed), "capacity");
});

for (const step of ["create", "commit"] as const) {
  test(
    "initial " + step + " failure preserves the SQLite error without binding a partial catalog",
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "vitrine-init-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
      const source = join(root, "source"),
        store = join(root, "store");
      await mkdir(source);
      await mkdir(store);
      const exec = DatabaseSync.prototype.exec;
      const writeError = Object.assign(Error("synthetic WAL write failure"), {
        code: "ERR_SQLITE_ERROR",
        errcode: 778,
      });
      const hook = t.mock.method(
        DatabaseSync.prototype,
        "exec",
        function (this: DatabaseSync, sql: string) {
          if (step === "create" && sql === "BEGIN IMMEDIATE")
            exec.call(this, "PRAGMA max_page_count=1");
          if (step === "commit" && sql.includes("user_version=2")) {
            // A WAL write error can end the transaction inside COMMIT. Model
            // that state here without changing the test process's file limits.
            exec.call(this, "ROLLBACK");
            throw writeError;
          }
          return exec.call(this, sql);
        },
      );
      try {
        await assert.rejects(
          openLocalLibrary(store, source).then((db) => db.close()),
          (e) => (step === "create" ? storageFailure(e) === "capacity" : e === writeError),
        );
      } finally {
        hook.mock.restore();
      }
      const partial = new DatabaseSync(join(store, "catalog.sqlite"), { readOnly: true });
      try {
        assert.equal(partial.prepare("PRAGMA user_version").get()?.user_version, 0);
        assert.equal(partial.prepare("SELECT 1 FROM sqlite_schema").get(), undefined);
      } finally {
        partial.close();
      }
      await assert.rejects(
        openLocalLibrary(store, source).then((db) => db.close()),
        /Unrecognized desktop catalog/,
      );
    },
  );
}
