import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
  open as openFile,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openLocalLibrary } from "./local-library.ts";
import { runQueuedCopies } from "./copy-worker.ts";

// Same dimensions and length, different pixels. A size check cannot detect drift.
const a = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);
const b = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  "base64",
);
const names = ["a.png", "b.png"];

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-queue-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const source = join(root, "input");
  const output = join(root, "catalog");
  await mkdir(source);
  await mkdir(output);
  await writeFile(join(source, names[0]), a);
  await writeFile(join(source, names[1]), b);
  const open = () => openLocalLibrary(output, source);
  const db = await open();
  return { source, output, open, db };
}

test("a queued copy survives process exit and publishes exactly once on restart", async (t) => {
  const { source, output, open, db } = await fixture(t);
  const id = await db.queueCopy(names).finally(() => db.close());
  const entry = new URL("./local-library.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
    import {openLocalLibrary} from ${JSON.stringify(entry)};
    const db=await openLocalLibrary(process.argv[1],process.argv[2]);
    await db.resumeCopy(process.argv[3], undefined, (done) => { if (done===1) process.exit(37); });
  `,
      output,
      source,
      id,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(child.status, 37, child.stderr);
  const retry = await open();
  try {
    assert.deepEqual(retry.list(), []);
    assert.deepEqual(
      retry.pendingCopies().map((row) => [row.id, row.pages]),
      [[id, 2]],
    );
    assert.equal(await retry.resumeCopy(id), 2);
    assert.deepEqual(retry.pendingCopies(), []);
    assert.deepEqual(await retry.read(1), a);
    assert.deepEqual(await retry.read(2), b);
    await assert.rejects(retry.resumeCopy(id), /unknown|completed/i);
  } finally {
    retry.close();
  }
  const offline = await openLocalLibrary(output);
  try {
    assert.equal(offline.list().length, 2);
    assert.deepEqual(offline.pendingCopies(), []);
  } finally {
    offline.close();
  }
});

test("reject changed source bytes and allow retry only when the original returns", async (t) => {
  const { source, db } = await fixture(t);
  try {
    const id = await db.queueCopy(names);
    await writeFile(join(source, names[1]), a);
    await assert.rejects(db.resumeCopy(id), /image changed/i);
    assert.deepEqual(db.list(), []);
    assert.equal(db.pendingCopies()[0].id, id);
    await writeFile(join(source, names[1]), b);
    assert.equal(await db.resumeCopy(id), 2);
    assert.deepEqual(await db.read(2), b);
  } finally {
    db.close();
  }
});

test("abort leaves a copy pending, explicit cancellation by another writer prevents publication", async (t) => {
  const { db, open } = await fixture(t);
  const other = await open();
  try {
    const id = await db.queueCopy(names);
    const abort = new AbortController();
    await assert.rejects(
      db.resumeCopy(id, abort.signal, () => abort.abort()),
      { name: "AbortError" },
    );
    assert.equal(other.pendingCopies()[0].id, id);
    assert.deepEqual(db.list(), []);
    let removed = 0;
    await assert.rejects(
      db.resumeCopy(id, undefined, (n) => {
        if (n === 2) removed = Number(other.cancelCopy(id));
      }),
      /cancelled/i,
    );
    assert.equal(removed, 2);
    assert.equal(other.cancelCopy(id), 0);
    assert.deepEqual(db.pendingCopies(), []);
    assert.deepEqual(db.list(), []);
  } finally {
    other.close();
    db.close();
  }
});

test("a queued copy cannot supersede a newer catalog revision after source bytes revert", async (t) => {
  const { source, db, open } = await fixture(t);
  const other = await open();
  try {
    // The first page is inserted before the second page conflicts. Both
    // the insert and queue consumption must roll back.
    await db.ingest(["b.png"], "reference");
    const id = await db.queueCopy(names);
    await writeFile(join(source, names[1]), a);
    assert.equal(await other.ingest(["b.png"], "copy"), 1);
    await writeFile(join(source, names[1]), b);
    await assert.rejects(db.resumeCopy(id), /revision changed/i);
    assert.equal(db.pendingCopies()[0].id, id);
    assert.equal(db.pendingCopies()[0].pages, 2);
    assert.equal(db.list().length, 1);
    assert.deepEqual(await db.read(2), a);
  } finally {
    other.close();
    db.close();
  }
});

test("an offline source leaves the pending job intact for reconnection", async (t) => {
  const { db, source, open } = await fixture(t);
  const id = await db.queueCopy(names).finally(() => db.close());
  await rename(source, source + "-away");
  const offline = await open();
  try {
    assert.equal(offline.pendingCopies()[0].id, id);
    await assert.rejects(offline.resumeCopy(id), /unavailable|offline/i);
    assert.throws(() => offline.cancelCopy(id), /reconnect/i);
    assert.deepEqual(offline.list(), []);
  } finally {
    offline.close();
  }
  await rename(source + "-away", source);
  const online = await open();
  try {
    assert.equal(await online.resumeCopy(id), 2);
    assert.deepEqual(online.pendingCopies(), []);
  } finally {
    online.close();
  }
});

test("invalid, missing or aborted input cannot leave a partial job", async (t) => {
  const { db } = await fixture(t);
  try {
    await assert.rejects(db.queueCopy([]), /invalid/i);
    await assert.rejects(db.queueCopy(["a.png", "a.png"]), /invalid/i);
    await assert.rejects(db.queueCopy(["a.png", "missing.png"]), /ENOENT/);
    await assert.rejects(db.queueCopy(names, AbortSignal.abort()), { name: "AbortError" });
    assert.deepEqual(db.pendingCopies(), []);
    assert.deepEqual(db.list(), []);
  } finally {
    db.close();
  }
});

test("background snapshot skips a changed source, finishes other jobs and resumes after repair", async (t) => {
  const { source, output, db } = await fixture(t);
  const task = { directory: output, source };
  try {
    const first = await db.queueCopy(["a.png"]);
    const second = await db.queueCopy(["b.png"]);
    await writeFile(join(source, "a.png"), b);
    await assert.rejects(runQueuedCopies(task, AbortSignal.abort()), { name: "AbortError" });
    assert.deepEqual(await runQueuedCopies(task), [
      { id: first, state: "pending", pages: 0 },
      { id: second, state: "saved", pages: 1 },
    ]);
    assert.deepEqual(await db.read(1), b);
    await writeFile(join(source, "a.png"), a);
    assert.deepEqual(await runQueuedCopies(task), [{ id: first, state: "saved", pages: 1 }]);
    assert.deepEqual(await db.read(2), a);
    assert.deepEqual(await runQueuedCopies(task), []);
  } finally {
    db.close();
  }
});

test("an unknown cancellation on a fresh catalog is a no-op", async (t) => {
  const { db } = await fixture(t);
  try {
    assert.equal(db.hasPendingCopy("missing"), false);
    assert.equal(db.cancelCopy("missing"), 0);
    assert.deepEqual(db.pendingCopies(), []);
    await assert.rejects(db.resumeCopy("missing"), /unknown|completed/i);
    const id = await db.queueCopy(names);
    assert.equal(db.cancelCopy("missing"), 0);
    assert.equal(db.hasPendingCopy(id), true);
    assert.equal(db.cancelCopy(id), 2);
    assert.equal(db.hasPendingCopy(id), false);
    assert.equal(db.cancelCopy(id), 0);
  } finally {
    db.close();
  }
});

test("two worker snapshots publish each request once, leaving an early cancellation untouched", async (t) => {
  const { db, output, source } = await fixture(t);
  const task = { directory: output, source };
  try {
    const cancelled = await db.queueCopy(["b.png"]);
    const active = await db.queueCopy(["a.png"]);
    assert.equal(db.cancelCopy(cancelled), 1);
    const results = (await Promise.all([runQueuedCopies(task), runQueuedCopies(task)])).flat();
    assert.deepEqual(
      results.filter((r) => r.state === "saved"),
      [{ id: active, state: "saved", pages: 1 }],
    );
    assert.ok(results.every((r) => r.id === active));
    assert.deepEqual(db.pendingCopies(), []);
    assert.equal(db.list().length, 1);
    assert.deepEqual(await db.read(1), a);
  } finally {
    db.close();
  }
});

test("copy workers cannot initialize a new catalog or migrate a legacy one", async (t) => {
  const { source, output, db } = await fixture(t);
  db.close();
  const empty = output + "-empty";
  await mkdir(empty);
  await assert.rejects(runQueuedCopies({ directory: empty, source }), /missing desktop catalog/i);
  assert.deepEqual(await readdir(empty), []);

  const path = join(output, "catalog.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP TABLE source_binding; PRAGMA user_version=1;");
  legacy.close();
  await assert.rejects(runQueuedCopies({ directory: output, source }), /open.*catalog/i);
  const view = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(view.prepare("PRAGMA user_version").get()?.user_version, 1);
  } finally {
    view.close();
  }
});

test("a non-image or oversized page cannot strand an unpublishable copy in the queue", async (t) => {
  const { db, source } = await fixture(t);
  try {
    const oversized = Buffer.from(b);
    oversized.writeUInt32BE(48_000_001, 16);
    for (const invalid of [Buffer.from("invalid"), oversized]) {
      await writeFile(join(source, names[1]), invalid);
      await assert.rejects(db.queueCopy(names), /unsupported or oversized/i);
      assert.deepEqual(db.pendingCopies(), []);
    }
    await writeFile(join(source, names[1]), b);
    assert.equal(await db.resumeCopy(await db.queueCopy(names)), 2);
  } finally {
    db.close();
  }
});

test("a worker with no requests does not recreate missing object storage", async (t) => {
  const { db, source, output } = await fixture(t);
  db.close();
  const objects = join(output, "objects");
  await rename(objects, objects + "-away");
  await assert.rejects(runQueuedCopies({ directory: output, source }), /ENOENT/);
  assert.ok(!(await readdir(output)).includes("objects"));
});

for (const failAt of ["objects", "catalog"]) {
  test(
    "Linux directory sync failure at " + failAt + " retains the queue and permits retry",
    { skip: process.platform !== "linux" },
    async (t) => {
      const { db, output, open } = await fixture(t);
      const id = await db.queueCopy(names);
      const objects = join(output, "objects");
      const objectInfo = await stat(objects);
      const rootInfo = await stat(output);
      const probe = await openFile(objects, "r");
      const prototype = Object.getPrototypeOf(probe) as FileHandle;
      await probe.close();
      const sync = prototype.sync;
      const events: string[] = [];
      let failing = true;
      t.mock.method(prototype, "sync", async function (this: FileHandle) {
        const info = await this.stat();
        if (info.isDirectory()) {
          const dir = info.ino === objectInfo.ino ? "objects" : "catalog";
          if (dir === "catalog") assert.equal(info.ino, rootInfo.ino);
          events.push(dir);
          if (failing && dir === failAt) throw Error("Injected directory flush failure");
        } else {
          events.push("file");
        }
        await sync.call(this);
      });
      try {
        await assert.rejects(db.resumeCopy(id), /directory flush failure/);
        assert.deepEqual(db.list(), []);
        assert.ok(db.hasPendingCopy(id));
        assert.deepEqual(
          events,
          failAt === "objects"
            ? ["file", "file", "objects"]
            : ["file", "file", "objects", "catalog"],
        );
      } finally {
        db.close();
      }
      // A retry reuses the complete but previously unconfirmed objects.
      // It must flush both directories before consuming the durable job.
      failing = false;
      events.length = 0;
      const retry = await open();
      try {
        assert.equal(await retry.resumeCopy(id), 2);
        assert.deepEqual(events, ["objects", "catalog"]);
        assert.deepEqual(retry.pendingCopies(), []);
        assert.deepEqual(await retry.read(1), a);
        assert.deepEqual(await retry.read(2), b);
      } finally {
        retry.close();
      }
    },
  );
}

for (const change of ["file", "directory", "revision", "abort"]) {
  test(
    "queue admission rechecks " + change + " at lock acquisition and allows retry",
    async (t) => {
      const { db, source, output } = await fixture(t);
      const execute = DatabaseSync.prototype.exec;
      const moved = source + "-away";
      const controller = new AbortController();
      let injected = false;
      try {
        await db.ingest(["a.png"], "reference");
        const earlier = await db.queueCopy(["b.png"]);
        DatabaseSync.prototype.exec = function (sql) {
          if (sql === "BEGIN IMMEDIATE" && !injected) {
            injected = true;
            if (change === "revision") {
              const writer = new DatabaseSync(join(output, "catalog.sqlite"));
              try {
                writer.exec(`INSERT INTO history(name,digest,mode,bytes,width,height)
                SELECT name,digest,mode,bytes,width,height FROM history LIMIT 1`);
              } finally {
                writer.close();
              }
            } else if (change === "file") {
              renameSync(join(source, "a.png"), join(source, "old.png"));
              writeFileSync(join(source, "a.png"), b);
            } else if (change === "directory") {
              renameSync(source, moved);
              symlinkSync(moved, source, "junction");
            } else {
              controller.abort();
            }
          }
          return execute.call(this, sql);
        };
        await assert.rejects(db.queueCopy(names, controller.signal), /changed|aborted/i);
        assert.equal(injected, true);
        assert.deepEqual(
          db.pendingCopies().map((row) => row.id),
          [earlier],
        );
        assert.equal(db.list()[0].revision, change === "revision" ? 2 : 1);
        if (change === "directory") {
          unlinkSync(source);
          renameSync(moved, source);
        }
        assert.equal(await db.resumeCopy(await db.queueCopy(names)), 2);
        assert.deepEqual(await db.read(Number(db.list()[0].revision)), change === "file" ? b : a);
        assert.deepEqual(
          db.pendingCopies().map((row) => row.id),
          [earlier],
        );
      } finally {
        DatabaseSync.prototype.exec = execute;
        db.close();
      }
    },
  );
}

test("queue admission uses the filenames selected at invocation", async (t) => {
  const { db } = await fixture(t);
  try {
    const selection = ["a.png"];
    const request = db.queueCopy(selection);
    selection[0] = "b.png";
    assert.equal(await db.resumeCopy(await request), 1);
    assert.equal(db.list()[0].name, "a.png");
    assert.deepEqual(await db.read(1), a);
  } finally {
    db.close();
  }
});

test("host progress excludes identifiers and announces saves only after publication", async (t) => {
  const { source, output, db } = await fixture(t);
  try {
    const failed = await db.queueCopy(names);
    const valid = await db.queueCopy(["a.png"]);
    await writeFile(join(source, "b.png"), a);
    const events: unknown[] = [];
    const published: number[] = [];
    const results = await runQueuedCopies({ directory: output, source }, undefined, (event) => {
      events.push(event);
      if (event.state === "saved") published.push(db.list().length);
    });
    assert.deepEqual(results, [
      { id: failed, state: "pending", pages: 0 },
      { id: valid, state: "saved", pages: 1 },
    ]);
    assert.deepEqual(events, [
      { job: 1, jobs: 2, state: "preparing", pages: 1, total: 2 },
      { job: 1, jobs: 2, state: "pending", pages: 0, total: 2 },
      { job: 2, jobs: 2, state: "preparing", pages: 1, total: 1 },
      { job: 2, jobs: 2, state: "saved", pages: 1, total: 1 },
    ]);
    assert.deepEqual(published, [1]);
    assert.deepEqual(db.pendingCopies().map((item) => item.id), [failed]);
  } finally {
    db.close();
  }
});

test("a disconnected notification sink cannot turn a saved copy into a retry", async (t) => {
  const { source, output, db } = await fixture(t);
  try {
    const id = await db.queueCopy(names);
    const task = { directory: output, source };
    let attempts = 0;
    const results = await runQueuedCopies(task, undefined, () => {
      attempts++;
      if (attempts === 1) throw Error("Window closed");
      return Promise.reject(Error("Notification permission denied"));
    });
    assert.equal(attempts, 3);
    assert.deepEqual(results, [{ id, state: "saved", pages: 2 }]);
    assert.deepEqual(await runQueuedCopies(task), []);
    assert.deepEqual(await db.read(1), a);
    assert.deepEqual(await db.read(2), b);
  } finally {
    db.close();
  }
});
