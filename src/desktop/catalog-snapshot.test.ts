import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
  stat,
  symlink,
  type FileHandle,
} from "node:fs/promises";
import { readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runQueuedCopies } from "./copy-worker.ts";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";
import { openResumableBook } from "./offline-resume.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const other = Buffer.concat([png, Buffer.from("second")]);
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vitrine-checkpoint-"));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const input = join(dir, "source"),
    root = join(dir, "managed"),
    dest = join(dir, "offline");
  for (const path of [input, root, dest]) await mkdir(path);
  for (const name of ["a.png", "b.png", "link.png", "queued.png"])
    await writeFile(join(input, name), png);
  const db = await openLocalLibrary(root, input);
  closers.push(() => db.close());
  await db.ingest(["a.png", "b.png"], "copy");
  const revision = Number(db.list()[0].revision);
  await writeFile(join(input, "a.png"), other);
  await db.ingest(["a.png"], "copy");
  await db.ingest(["link.png"], "reference");
  const pending = await db.queueCopy(["queued.png"]);
  return { db, input, root, dest, revision, pending, cleanup: (fn: () => unknown) => closers.push(fn) };
}
test("independent offline snapshot includes history, committed WAL, references and resumable queue", async (t) => {
  const { db, root, input, dest, revision, pending } = await fixture(t);
  const { directory, catalogDigest, ...summary } = await db.snapshot(dest);
  assert.match(catalogDigest, /^[0-9a-f]{64}$/);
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

test("nested backup attempts preserve a detached snapshot and allow sibling destinations", async (t) => {
  const { db, dest } = await fixture(t);
  const first = await db.snapshot(dest);
  // A renamed, detached copy has no connection to the open catalog.
  const preserved = join(dest, "saved");
  await rename(first.directory, preserved);
  const objects = join(preserved, "objects");
  const before = await verifyRecoverySnapshot(preserved, first.catalogDigest);
  const names = (await readdir(objects)).sort();
  const alias = join(dest, "alias");
  await symlink(objects, alias, "junction");
  for (const folder of [objects, preserved, alias]) {
    await assert.rejects(db.snapshot(folder), /outside/);
  }
  assert.deepEqual((await readdir(objects)).sort(), names);
  assert.deepEqual((await readdir(preserved)).sort(), ["catalog.sqlite", "objects"]);

  const sibling = join(dest, "saved-2");
  await mkdir(sibling);
  const second = await db.snapshot(sibling);
  assert.deepEqual(await verifyRecoverySnapshot(second.directory, second.catalogDigest), before);
  assert.deepEqual(await verifyRecoverySnapshot(preserved, first.catalogDigest), before);
});

test("new catalog initialization cannot reuse another snapshot's object directory", async (t) => {
  const { db, dest, input } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const objects = join(directory, "objects");
  const alias = join(dest, "shortcut");
  await symlink(objects, alias, "junction");
  for (const path of [objects, alias]) {
    await assert.rejects(
      openLocalLibrary(path, input).then((library) => library.close()),
      /outside/,
    );
  }
  const sibling = join(dest, "catalog");
  await mkdir(sibling);
  const writer = await openLocalLibrary(sibling, input);
  try {
    assert.equal(await writer.ingest(["a.png"], "copy"), 1);
  } finally {
    writer.close();
  }
  assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 2);
});

test("a cancelled snapshot keeps its staged files separate from a retry", async (t) => {
  const { db, dest } = await fixture(t);
  const stop = new AbortController();
  await assert.rejects(db.snapshot(dest, { signal: stop.signal, onCopy: () => stop.abort() }), {
    name: "AbortError",
  });
  const [name] = await readdir(dest);
  const partial = join(dest, name);
  const objects = join(partial, "objects");
  const names = await readdir(objects);
  await assert.rejects(db.snapshot(objects), /outside/);
  assert.deepEqual(await readdir(objects), names);
  assert.deepEqual((await readdir(partial)).sort(), [".pending.sqlite", "objects"]);
  const retry = await db.snapshot(dest);
  assert.equal((await verifyRecoverySnapshot(retry.directory, retry.catalogDigest)).objects, 2);
});

test("a disconnected v2 snapshot still excludes its bound source and subfolders", async (t) => {
  const { root, input, dest, cleanup } = await fixture(t);
  const offline = await openLocalLibrary(root);
  cleanup(() => offline.close());
  const nested = join(input, "albums");
  await mkdir(nested);
  await assert.rejects(offline.snapshot(nested), /outside/);
  await assert.rejects(offline.snapshot(input), /outside/);
  assert.deepEqual(await readdir(nested), []);
  const saved = await offline.snapshot(dest);
  assert.equal((await verifyRecoverySnapshot(saved.directory, saved.catalogDigest)).objects, 2);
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

test("an unexpected staging object prevents publication and survives the retry", async (t) => {
  const { db, dest } = await fixture(t);
  let extra = "";
  await assert.rejects(
    db.snapshot(dest, {
      onCopy(count) {
        if (count !== 1) return;
        extra = join(dest, readdirSync(dest)[0], "objects", ".incoming-elsewhere");
        writeFileSync(extra, "other writer", { flag: "wx" });
      },
    }),
    /Unexpected files in snapshot objects/,
  );
  const [partial] = await readdir(dest);
  assert.deepEqual((await readdir(join(dest, partial))).sort(), [".pending.sqlite", "objects"]);
  const saved = await db.snapshot(dest);
  assert.equal((await verifyRecoverySnapshot(saved.directory, saved.catalogDigest)).objects, 2);
  assert.equal(await readFile(extra, "utf8"), "other writer");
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

test("The same revision in a restored catalog needs its own offline bookmark", async (t) => {
  const { db, root, dest, input } = await fixture(t);
  const marker = ".vitrine-resume-v1";
  const original = await openResumableBook(root);
  try {
    await original.read(2);
    original.remember(2);
    const prior = await readFile(join(root, marker));
    const { directory } = await db.snapshot(dest);
    await rm(input, { recursive: true });
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(marker)),
      [],
    );
    const copy = await openResumableBook(directory);
    const saved = join(directory, marker);
    try {
      assert.deepEqual(copy.resume(), { status: "none" });
      // Manually transferring the original marker cannot silently advance the copy.
      await writeFile(saved, prior);
      assert.deepEqual(copy.resume(), { status: "unavailable" });
      await rm(saved);
      assert.deepEqual(copy.resume(), { status: "none" });
      await copy.read(2);
      copy.remember(2);
      assert.notDeepEqual(await readFile(saved), prior);
      await copy.read(1);
      copy.remember(1);
    } finally {
      copy.close();
    }
    const reopened = await openResumableBook(directory);
    try {
      assert.deepEqual(reopened.resume(), { status: "ready", ordinal: 1 });
      assert.deepEqual(original.resume(), { status: "ready", ordinal: 2 });
      assert.deepEqual(await readFile(join(root, marker)), prior);
    } finally {
      reopened.close();
    }
  } finally {
    original.close();
  }
});

test("verify a moved copy without a source, sidecar writes or job execution", async (t) => {
  const { db, input, dest } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const moved = join(dest, "Moved #100% 日本");
  await rename(directory, moved);
  await rm(input, { recursive: true });
  const catalog = join(moved, "catalog.sqlite");
  const files = () => readdir(moved).then((entries) => entries.sort());
  const before = await readFile(catalog);
  const controller = new AbortController();
  await assert.rejects(
    verifyRecoverySnapshot(moved, catalogDigest, {
      signal: controller.signal,
      onVerified: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
  const counts: number[] = [];
  assert.deepEqual(
    await verifyRecoverySnapshot(moved, catalogDigest, {
      onVerified: (n) => counts.push(n),
    }),
    { revisions: 4, references: 1, queued: 1, objects: 2 },
  );
  assert.deepEqual(counts, [1, 2]);
  assert.deepEqual(await files(), ["catalog.sqlite", "objects"]);
  assert.deepEqual(await readFile(catalog), before);
  assert.equal(db.pendingCopies().length, 1);
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    await writeFile(catalog + suffix, "keep");
    await assert.rejects(verifyRecoverySnapshot(moved, catalogDigest), /recovery files/);
    assert.equal(await readFile(catalog + suffix, "utf8"), "keep");
    await rm(catalog + suffix);
  }
  await writeFile(catalog, Buffer.concat([before, Buffer.from("other")]));
  await assert.rejects(verifyRecoverySnapshot(moved, catalogDigest), /saved digest/);
});

test("detached verification rejects missing, damaged and changed-after-read objects", async (t) => {
  const { db, dest } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const objects = join(directory, "objects");
  const file = join(objects, String(db.list()[0].digest));
  const verify = () => verifyRecoverySnapshot(directory, catalogDigest);
  await writeFile(file, png);
  await assert.rejects(verify(), /damaged/);
  await rm(file);
  await assert.rejects(verify(), /missing/);
  await writeFile(file, other);
  await writeFile(join(objects, "unexpected"), "keep");
  await assert.rejects(verify(), /Unexpected files/);
  await rm(join(objects, "unexpected"));
  await assert.rejects(
    verifyRecoverySnapshot(directory, catalogDigest, {
      onVerified(n) {
        if (n === 2) writeFileSync(file, png);
      },
    }),
    /changed/,
  );
});

test("snapshot checker reports counts, flags external dependencies and suppresses paths on failure", async (t) => {
  const { db, dest } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const script = fileURLToPath(new URL("../../scripts/verify-snapshot.mjs", import.meta.url));
  const run = (dir: string, digest: string) => {
    const check = spawnSync(process.execPath, ["--experimental-strip-types", script, dir, digest], {
      encoding: "utf8",
    });
    assert.equal(check.stderr.includes(dir) || check.stdout.includes(dir), false);
    assert.equal(check.stderr.includes(digest) || check.stdout.includes(digest), false);
    return check;
  };
  const ok = run(directory, catalogDigest);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout.split("\n")[0]), {
    verified: true,
    revisions: 4,
    references: 1,
    queued: 1,
    objects: 2,
  });
  assert.match(ok.stdout, /original source/);
  assert.equal(run(join(directory, "private-volume"), catalogDigest).status, 1);
  assert.equal(run(directory, "0".repeat(64)).status, 1);
  assert.equal(run(directory, "bad-digest").status, 2);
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
  ["truncated binding", "UPDATE source_binding SET fingerprint=fingerprint||char(0)||'extra'"],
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

test("detached verification validates a legacy queue even with an accurate catalog digest", async (t) => {
  const { db, dest } = await fixture(t);
  const { directory } = await db.snapshot(dest);
  const catalog = join(directory, "catalog.sqlite");
  const legacy = new DatabaseSync(catalog);
  try {
    legacy.exec("UPDATE copy_queue SET prior=1");
  } finally {
    legacy.close();
  }
  const digest = createHash("sha256").update(await readFile(catalog)).digest("hex");
  let checked = 0;
  await assert.rejects(
    verifyRecoverySnapshot(directory, digest, { onVerified: () => checked++ }),
    /Invalid snapshot queue entry/,
  );
  assert.equal(checked, 0);
});

test("a reader delays the first cancellation on a restored catalog without losing work", async (t) => {
  const { db, input, dest, pending } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const file = join(directory, "catalog.sqlite");
  // Exercise the real SQLite lock with a short wait rather than sleeping
  // through the host's normal three second deadline.
  const exec = DatabaseSync.prototype.exec;
  const hook = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      exec.call(this, "PRAGMA busy_timeout=10");
    },
  );
  const restored = await openLocalLibrary(directory, input, "resume").finally(() =>
    hook.mock.restore(),
  );
  try {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      reader.exec("BEGIN; SELECT * FROM history");
      assert.equal(restored.cancelCopy("missing"), 0);
      assert.throws(() => restored.cancelCopy(pending), /locked/i);
      assert.ok(restored.hasPendingCopy(pending));
      assert.equal(
        createHash("sha256")
          .update(await readFile(file))
          .digest("hex"),
        catalogDigest,
      );
    } finally {
      reader.close();
    }
    assert.equal(restored.cancelCopy(pending), 1);
    assert.equal(restored.cancelCopy(pending), 0);
    assert.ok(db.hasPendingCopy(pending));
  } finally {
    restored.close();
  }
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(check.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  } finally {
    check.close();
  }
});
