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
