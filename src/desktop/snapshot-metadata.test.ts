import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openLocalLibrary } from "./local-library.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(root, "source"),
    store = join(root, "store"),
    dest = join(root, "dest");
  for (const path of [source, store, dest]) await mkdir(path);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(join(source, "a.png"), png);
  const seed = await openLocalLibrary(store, source);
  try {
    await seed.ingest(["a.png"], "copy");
  } finally {
    seed.close();
  }
  return { source, store, dest, png };
}

test("a pending snapshot catalog alone cannot be mistaken for a new empty library", async (t) => {
  const { store, dest, source } = await fixture(t);
  const db = await openLocalLibrary(store);
  try {
    const stop = new AbortController();
    await assert.rejects(db.snapshot(dest, { signal: stop.signal, onCopy: () => stop.abort() }), {
      name: "AbortError",
    });
  } finally {
    db.close();
  }
  const [name] = await readdir(dest);
  const partial = join(dest, name);
  // Model a partial directory transfer that retained only metadata.
  await rm(join(partial, "objects"), { recursive: true });
  const pending = join(partial, ".pending.sqlite");
  const bytes = await readFile(pending);
  await assert.rejects(
    openLocalLibrary(partial, source).then((db) => db.close()),
    /Missing desktop catalog/,
  );
  assert.deepEqual(await readdir(partial), [".pending.sqlite"]);
  assert.deepEqual(await readFile(pending), bytes);
});

for (const mutation of ["version", "binding"] as const) {
  test(
    "snapshot rejects a " + mutation + " change after offline open without publishing a catalog",
    async (t) => {
      const { store, dest, png } = await fixture(t);
      const db = await openLocalLibrary(store);
      const peer = new DatabaseSync(join(store, "catalog.sqlite"));
      try {
        const key = peer.prepare("SELECT fingerprint FROM source_binding WHERE slot=1").get()!
          .fingerprint;
        if (mutation === "version") peer.exec("PRAGMA user_version=99");
        else peer.exec("UPDATE source_binding SET fingerprint=printf('%064x',7)");
        await assert.rejects(db.snapshot(dest), /version|different source/i);
        const [partial] = await readdir(dest);
        assert.ok(!(await readdir(join(dest, partial))).includes("catalog.sqlite"));
        peer.exec("PRAGMA user_version=2");
        peer.prepare("UPDATE source_binding SET fingerprint=?").run(key);
        const saved = await db.snapshot(dest);
        const restored = await openLocalLibrary(saved.directory);
        try {
          assert.deepEqual(await restored.read(1), png);
        } finally {
          restored.close();
        }
      } finally {
        peer.close();
        db.close();
      }
    },
  );
}

test("inventory follows revision keys in readable snapshots with no implicit history rowid", async (t) => {
  const { store, dest, png } = await fixture(t);
  const peer = new DatabaseSync(join(store, "catalog.sqlite"));
  try {
    peer.exec(`ALTER TABLE history RENAME TO prior;
      CREATE TABLE history(revision INTEGER PRIMARY KEY,name TEXT NOT NULL,digest TEXT NOT NULL,
      mode TEXT NOT NULL,bytes INTEGER NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL) STRICT, WITHOUT ROWID;
      INSERT INTO history SELECT * FROM prior; DROP TABLE prior`);
  } finally {
    peer.close();
  }
  const original = await openLocalLibrary(store);
  try {
    const { directory } = await original.snapshot(dest);
    const saved = await openLocalLibrary(directory);
    try {
      assert.deepEqual(await saved.read(1), png);
      assert.equal((await saved.verifyCopies()).verified, 1);
    } finally {
      saved.close();
    }
  } finally {
    original.close();
  }
});

// node:sqlite replaces a malformed 0xff byte with U+FFFD when returning TEXT.
// The real UTF-8 spelling EF BF BD must still be a valid, distinct filename.
const literal = "\uFFFD.png";
const malformed = "CAST(X'FF2E706E67' AS TEXT)";

test("invalid UTF-8 cannot alias a reference during reading, backup or v1 migration", async (t) => {
  const { source, store, dest, png } = await fixture(t);
  await writeFile(join(source, literal), png);
  const db = await openLocalLibrary(store, source);
  const peer = new DatabaseSync(join(store, "catalog.sqlite"));
  try {
    try {
      await db.ingest([literal], "reference");
      assert.deepEqual(await db.read(2), png);
      peer.exec(`UPDATE history SET name=${malformed} WHERE revision=2`);
      assert.throws(() => db.list(), /invalid offline catalog entry/i);
      await assert.rejects(db.read(2), /invalid catalog entry/i);
      await assert.rejects(db.snapshot(dest), /snapshot revision/i);
    } finally {
      db.close();
    }
    peer.exec("DROP TABLE source_binding; PRAGMA user_version=1");
    await assert.rejects(
      openLocalLibrary(store, source).then((v) => v.close()),
      /v1 source/i,
    );
    assert.equal(peer.prepare("PRAGMA user_version").get()?.user_version, 1);
    peer.prepare("UPDATE history SET name=? WHERE revision=2").run(literal);
    const retry = await openLocalLibrary(store, source);
    try {
      assert.deepEqual(await retry.read(2), png);
      assert.equal(peer.prepare("PRAGMA user_version").get()?.user_version, 2);
    } finally {
      retry.close();
    }
  } finally {
    peer.close();
  }
});

test("invalid UTF-8 cannot consume a queued copy through an existing replacement character", async (t) => {
  const { source, store, dest, png } = await fixture(t);
  await writeFile(join(source, literal), png);
  const db = await openLocalLibrary(store, source);
  const peer = new DatabaseSync(join(store, "catalog.sqlite"));
  try {
    const id = await db.queueCopy([literal]);
    peer.exec(`UPDATE copy_queue SET id=${malformed}`);
    assert.throws(() => db.pendingCopies(), /invalid queued copy/i);
    await assert.rejects(db.snapshot(dest), /snapshot queue/i);
    peer.prepare(`UPDATE copy_queue SET id=?,name=${malformed}`).run(id);
    await assert.rejects(db.resumeCopy(id), /invalid queued copy/i);
    assert.ok(db.hasPendingCopy(id));
    assert.equal(db.list().length, 1);
    await assert.rejects(db.snapshot(dest), /snapshot queue/i);
    peer.prepare("UPDATE copy_queue SET name=?").run(literal);
    assert.equal(await db.resumeCopy(id), 1);
    assert.deepEqual(await db.read(2), png);
  } finally {
    peer.close();
    db.close();
  }
});

test("malformed input cannot cancel a real job with a literal replacement character", async (t) => {
  const { source, store } = await fixture(t);
  const db = await openLocalLibrary(store, source);
  const peer = new DatabaseSync(join(store, "catalog.sqlite"));
  try {
    await db.queueCopy(["a.png"]);
    peer.prepare("UPDATE copy_queue SET id=?").run("\uFFFD");
    for (const bad of ["\uD800", "\uDC00"]) {
      assert.throws(() => db.hasPendingCopy(bad), /invalid queued copy/i);
      assert.throws(() => db.cancelCopy(bad), /invalid queued copy/i);
      await assert.rejects(db.resumeCopy(bad), /invalid queued copy/i);
    }
    assert.equal(db.hasPendingCopy("\uFFFD"), true);
    assert.equal(db.cancelCopy("\uFFFD"), 1);
  } finally {
    peer.close();
    db.close();
  }
});
