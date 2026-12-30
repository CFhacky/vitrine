import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  writeFile,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runQueuedCopies } from "./copy-worker.ts";
import { openLocalLibrary } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const other = Buffer.concat([png, Buffer.from("second")]);
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vitrine-checkpoint-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(dir, "source"),
    root = join(dir, "managed"),
    dest = join(dir, "offline");
  for (const path of [input, root, dest]) await mkdir(path);
  for (const name of ["a.png", "b.png", "link.png", "queued.png"])
    await writeFile(join(input, name), png);
  const db = await openLocalLibrary(root, input);
  t.after(() => db.close());
  await db.ingest(["a.png", "b.png"], "copy");
  const revision = Number(db.list()[0].revision);
  await writeFile(join(input, "a.png"), other);
  await db.ingest(["a.png"], "copy");
  await db.ingest(["link.png"], "reference");
  const pending = await db.queueCopy(["queued.png"]);
  return { db, input, root, dest, revision, pending };
}
test("independent offline snapshot includes history, committed WAL, references and resumable queue", async (t) => {
  const { db, root, input, dest, revision, pending } = await fixture(t);
  const { directory, ...summary } = await db.snapshot(dest);
  assert.deepEqual(summary, {
    revisions: 4,
    references: 1,
    objects: 2,
    queued: 1,
    bytes: png.length + other.length,
  });
  const saved = await openLocalLibrary(directory);
  try {
    const [a, b, link] = saved.list();
    const key = String(b.digest);
    assert.notEqual(
      (await stat(join(root, "objects", key))).ino,
      (await stat(join(directory, "objects", key))).ino,
    );
    await writeFile(join(root, "objects", key), "damaged");
    assert.deepEqual(await saved.read(revision), png);
    assert.deepEqual(await saved.read(Number(a.revision)), other);
    assert.deepEqual(await saved.read(Number(b.revision)), png);
    await assert.rejects(saved.read(Number(link.revision)), /volume unavailable/);
    assert.deepEqual(
      saved.pendingCopies().map((row) => ({ ...row })),
      [{ id: pending, pages: 1 }],
    );
  } finally {
    saved.close();
  }
  const restored = await openLocalLibrary(directory, input, "resume");
  try {
    assert.equal(await restored.resumeCopy(pending), 1);
    assert.deepEqual(restored.pendingCopies(), []);
    assert.equal(db.pendingCopies().length, 1);
  } finally {
    restored.close();
  }
});

test("cancellation, damaged originals and replaced staging files cannot publish a catalog", async (t) => {
  const { db, root, input, dest } = await fixture(t);
  for (const parent of [input, root, join(root, "objects")])
    await assert.rejects(db.snapshot(parent), /outside/);
  const stop = new AbortController();
  await assert.rejects(db.snapshot(dest, { signal: stop.signal, onCopy: () => stop.abort() }), {
    name: "AbortError",
  });
  const earlier = await readdir(dest);
  await assert.rejects(
    db.snapshot(dest, {
      onCopy: (n) => {
        if (n !== 1) return;
        const folder = readdirSync(dest).find((name) => !earlier.includes(name))!;
        const target = join(dest, folder, "objects");
        writeFileSync(join(target, readdirSync(target)[0]), "tampered");
      },
    }),
    /Snapshot object changed/,
  );
  await writeFile(join(root, "objects", String(db.list()[0].digest)), png);
  await assert.rejects(db.snapshot(dest), /changed or damaged/);
  for (const folder of await readdir(dest))
    assert.equal((await readdir(join(dest, folder))).includes("catalog.sqlite"), false);
  assert.equal(db.list().length, 3);
});

test("a queue change after SQLite backup remains local to the live catalog", async (t) => {
  const { db, dest, pending } = await fixture(t);
  const { directory } = await db.snapshot(dest, {
    onCopy: (n) => {
      if (n === 1) db.cancelCopy(pending);
    },
  });
  assert.equal(db.pendingCopies().length, 0);
  const saved = await openLocalLibrary(directory);
  try {
    assert.equal(saved.pendingCopies().length, 1);
  } finally {
    saved.close();
  }
});

test("a full snapshot target can retry while a reader pins the worker's WAL changes", async (t) => {
  const { db, root, input, dest, revision, pending } = await fixture(t);
  const path = join(root, "catalog.sqlite");
  const control = new DatabaseSync(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    control.exec("PRAGMA busy_timeout=0");
    const checkpoint = control.prepare("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.equal(checkpoint.get()?.busy, 0);
    // Hold a real read transaction on the pre-worker catalog. The newer
    // history and replacement job must come from the WAL during backup.
    reader.exec("BEGIN");
    const count = reader.prepare("SELECT COUNT(*) AS n FROM history");
    assert.equal(count.get()?.n, 4);
    assert.deepEqual(await runQueuedCopies({ directory: root, source: input }), [
      { id: pending, state: "saved", pages: 1 },
    ]);
    const next = await db.queueCopy(["link.png"]);
    const blocked = checkpoint.get();
    assert.equal(blocked?.busy, 1);
    assert.ok(Number(blocked?.log) > Number(blocked?.checkpointed));

    // The first object is complete. Simulate deferred ENOSPC at the
    // second file's flush, without filling the machine's actual storage.
    const probe = await open(join(input, "a.png"), "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const sync = prototype.sync;
    let writes = 0;
    const hook = t.mock.method(prototype, "sync", async function (this: FileHandle) {
      if ((await this.stat()).isFile() && ++writes === 2)
        throw Object.assign(Error("Full snapshot target"), { code: "ENOSPC" });
      await sync.call(this);
    });
    await assert.rejects(db.snapshot(dest), { code: "ENOSPC" });
    hook.mock.restore();
    const [partial] = await readdir(dest);
    const incomplete = join(dest, partial);
    assert.ok(!(await readdir(incomplete)).includes("catalog.sqlite"));
    assert.deepEqual(await readdir(join(incomplete, "objects")), [db.list()[1].digest]);
    assert.deepEqual(await db.read(revision), png);
    assert.deepEqual(await db.read(Number(db.list()[0].revision)), other);
    assert.equal(checkpoint.get()?.busy, 1);

    const { directory, revisions, queued, objects } = await db.snapshot(dest);
    assert.notEqual(directory, incomplete);
    assert.deepEqual({ revisions, queued, objects }, { revisions: 5, queued: 1, objects: 2 });
    const restored = await openLocalLibrary(directory, input, "resume");
    try {
      assert.deepEqual(restored.list(), db.list());
      assert.deepEqual(await restored.read(revision), png);
      assert.deepEqual(await restored.read(Number(db.list()[0].revision)), other);
      assert.equal(restored.hasPendingCopy(pending), false);
      assert.equal(await restored.resumeCopy(next), 1);
      assert.equal(db.hasPendingCopy(next), true);
      assert.equal(count.get()?.n, 4);
    } finally {
      restored.close();
    }
    reader.exec("ROLLBACK");
    assert.equal(checkpoint.get()?.busy, 0);
  } finally {
    reader.close();
    control.close();
  }
});
