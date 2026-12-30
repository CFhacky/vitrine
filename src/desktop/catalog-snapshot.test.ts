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

for (const [label, change] of [
  ["catalog version", "PRAGMA user_version=9"],
  ["lost binding", "DELETE FROM source_binding"],
  ["changed source", "UPDATE source_binding SET fingerprint=lower(hex(randomblob(32)))"],
  ["reference shape", "UPDATE history SET width=0 WHERE mode='reference'"],
  ["reference name", "UPDATE history SET name='../outside.png' WHERE mode='reference'"],
  ["queued digest", "UPDATE copy_queue SET digest='broken'"],
  ["queued filename", "UPDATE copy_queue SET name='../lost.png'"],
  ["foreign prior", "UPDATE copy_queue SET prior=1"],
  ["missing prior", "UPDATE copy_queue SET prior=100"],
] as const) {
  test("snapshot refuses invalid " + label + " before copying objects", async (t) => {
    const { db, root, dest, revision } = await fixture(t);
    const other = new DatabaseSync(join(root, "catalog.sqlite"));
    try {
      other.exec(change);
      assert.equal(other.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    } finally {
      other.close();
    }
    let copied = 0;
    await assert.rejects(db.snapshot(dest, { onCopy: () => copied++ }), /snapshot|binding|source/i);
    assert.equal(copied, 0);
    for (const dir of await readdir(dest))
      assert.equal((await readdir(join(dest, dir))).includes("catalog.sqlite"), false);
    assert.deepEqual(await db.read(revision), png);
  });
}

test("valid superseded queue intent survives snapshot without reading external images", async (t) => {
  const { db, root, input, dest } = await fixture(t);
  const job = await db.queueCopy(["a.png"]);
  await writeFile(join(input, "a.png"), png);
  await db.ingest(["a.png"], "copy");
  await rm(input, { recursive: true });
  const offline = await openLocalLibrary(root);
  try {
    const result = await offline.snapshot(dest);
    const saved = await openLocalLibrary(result.directory);
    try {
      assert.equal(result.queued, 2);
      assert.equal(saved.hasPendingCopy(job), true);
      assert.equal(result.references, 1);
    } finally {
      saved.close();
    }
  } finally {
    offline.close();
  }
});

test("snapshot bounds each job independently and can stop during queue validation", async (t) => {
  const { db, root, dest, pending, revision } = await fixture(t);
  function alter(sql: string) {
    const other = new DatabaseSync(join(root, "catalog.sqlite"));
    try {
      other.exec(sql);
    } finally {
      other.close();
    }
  }
  // No source files are needed to validate the frozen queue. Two IDs
  // differing only by case must not be combined into one oversized job.
  alter(`
    WITH RECURSIVE pages(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM pages WHERE n<4097)
    INSERT INTO copy_queue(id,name,digest,prior)
      SELECT 'Batch', n || '.png', digest, NULL FROM pages, history WHERE revision=1;
    INSERT INTO copy_queue(id,name,digest,prior)
      SELECT 'batch','1.png',digest,NULL FROM history WHERE revision=1;
  `);
  let copied = 0;
  const onCopy = () => copied++;
  const stop = new AbortController();
  const prepare = DatabaseSync.prototype.prepare;
  const hook = t.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      // Abort on the first event-loop turn after starting the queue scan,
      // before the invalid 4,097th row. This also exercises iterator cleanup.
      if (/\bFROM\s+copy_queue\b/i.test(sql)) setImmediate(() => stop.abort());
      return prepare.call(this, sql);
    },
  );
  await assert.rejects(db.snapshot(dest, { signal: stop.signal, onCopy }), { name: "AbortError" });
  hook.mock.restore();
  await assert.rejects(db.snapshot(dest, { onCopy }), /Invalid snapshot queue entry/);
  assert.equal(copied, 0);
  for (const folder of await readdir(dest))
    assert.equal((await readdir(join(dest, folder))).includes("catalog.sqlite"), false);
  assert.deepEqual(await db.read(revision), png);
  alter("DELETE FROM copy_queue WHERE id='Batch' AND name='4097.png'");
  const result = await db.snapshot(dest);
  assert.equal(result.queued, 4098);
  const saved = await openLocalLibrary(result.directory);
  try {
    const counts = new Map(saved.pendingCopies().map((row) => [row.id, row.pages]));
    assert.deepEqual(
      counts,
      new Map([
        [pending, 1],
        ["Batch", 4096],
        ["batch", 1],
      ]),
    );
  } finally {
    saved.close();
  }
});
