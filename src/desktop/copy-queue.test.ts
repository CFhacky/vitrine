import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  utimes,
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
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const source = join(root, "input");
  const output = join(root, "catalog");
  await mkdir(source);
  await mkdir(output);
  await writeFile(join(source, names[0]), a);
  await writeFile(join(source, names[1]), b);
  const open = () => openLocalLibrary(output, source);
  const db = await open();
  return { source, output, open, db, cleanup: (fn: () => unknown) => closers.push(fn) };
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
    { encoding: "utf8", timeout: 30000 },
  );
  assert.ifError(child.error);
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

test("a failed read and close pause the worker after staging and restart drains both jobs", async (t) => {
  const { db, output, source } = await fixture(t);
  const task = { directory: output, source };
  const padded = Buffer.concat([b, Buffer.alloc(256 * 1024)]);
  await writeFile(join(source, "b.png"), padded);
  await writeFile(join(source, "c.png"), b);
  const first = await db.queueCopy(names);
  const second = await db.queueCopy(["c.png"]);
  db.close();
  // Fail the second chunk of the second source, then report a cleanup error
  // after actually releasing the handle. Only this worker sees the fault.
  const entry = new URL("./copy-worker.ts", import.meta.url).href;
  const worker = new Worker(
    `
    const fs = require("node:fs/promises");
    const open = fs.open;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (require("node:path").basename(args[0]) === "b.png") {
        const read = handle.read.bind(handle);
        const close = handle.close.bind(handle);
        handle.read = async (...args) => {
          if (args[1] > 0) throw Object.assign(Error("private read"), { code: "EIO" });
          return read(...args);
        };
        handle.close = async () => {
          await close();
          throw Object.assign(Error("private close"), { code: "EBADF" });
        };
      }
      return handle;
    };
    require("node:module").syncBuiltinESMExports();
    import(${JSON.stringify(entry)});
    `,
    {
      eval: true,
      workerData: {
        ...task,
        stopFlag: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
        role: "vitrine-copy-worker",
        reporting: true,
      },
    },
  );
  const messages: unknown[] = [];
  worker.on("message", (message) => messages.push(message));
  assert.deepEqual(await once(worker, "exit"), [0]);
  assert.deepEqual(messages, [
    { status: { job: 1, jobs: 2, state: "preparing", pages: 1, total: 2 } },
    {
      status: { job: 1, jobs: 2, state: "pending", pages: 0, total: 2, blockedBy: "storage" },
      result: { id: first, state: "pending", pages: 0, blockedBy: "storage" },
    },
  ]);
  const retry = await openLocalLibrary(output);
  try {
    assert.deepEqual(retry.list(), []);
    assert.deepEqual(
      retry.pendingCopies().map((r) => r.id),
      [first, second],
    );
    assert.equal((await readdir(join(output, "objects"))).length, 1);
    assert.deepEqual(await runQueuedCopies(task), [
      { id: first, state: "saved", pages: 2 },
      { id: second, state: "saved", pages: 1 },
    ]);
    assert.deepEqual(await retry.read(1), a);
    assert.deepEqual(await retry.read(2), padded);
    assert.deepEqual(await retry.read(3), b);
    assert.deepEqual(await runQueuedCopies(task), []);
  } finally {
    retry.close();
  }
});

// Inject failures into this disposable worker only, at the point between
// staging the synced output and publishing its hard link.
function stagingWorker(
  task: { directory: string; source: string },
  failure: "before" | "after" | "ENOSPC" | "EDQUOT",
) {
  const entry = new URL("./copy-worker.ts", import.meta.url).href;
  const stopFlag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  return new Worker(
    `
    const fs = require("node:fs/promises");
    const link = fs.link;
    const failure = ${JSON.stringify(failure)};
    fs.link = async (...args) => {
      if (failure === "after") await link(...args);
      if (failure === "before" || failure === "after") process.exit(37);
      throw Object.assign(Error("private volume detail"), { code: failure });
    };
    require("node:module").syncBuiltinESMExports();
    import(${JSON.stringify(entry)});
    `,
    { eval: true, workerData: { ...task, stopFlag, role: "vitrine-copy-worker" } },
  );
}

for (const code of ["ENOSPC", "EDQUOT"] as const) {
  test(code + " stops the worker without dropping requests or exposing volume details", async (t) => {
    const { db, output, source } = await fixture(t);
    const task = { directory: output, source };
    try {
      const first = await db.queueCopy(["a.png"]);
      const second = await db.queueCopy(["b.png"]);
      const messages: unknown[] = [];
      const worker = stagingWorker(task, code);
      worker.on("message", (message) => messages.push(message));
      assert.deepEqual(await once(worker, "exit"), [0]);
      assert.deepEqual(messages, [{
        status: { job: 1, jobs: 2, state: "pending", pages: 0, total: 1, blockedBy: "capacity" },
        result: { id: first, state: "pending", pages: 0, blockedBy: "capacity" },
      }]);
      assert.deepEqual(await readdir(join(output, "objects")), []);
      assert.deepEqual(db.list(), []);
      assert.deepEqual(db.pendingCopies().map((row) => row.id), [first, second]);
      assert.deepEqual(await runQueuedCopies(task), [
        { id: first, state: "saved", pages: 1 },
        { id: second, state: "saved", pages: 1 },
      ]);
    } finally {
      db.close();
    }
  });
}

for (const linked of [false, true]) {
  test(`copy worker exit ${linked ? "after" : "before"} linking an incoming object preserves recovery`, async (t) => {
    const { db, output, source } = await fixture(t);
    const id = await db.queueCopy(names).finally(() => db.close());
    const task = { directory: output, source };
    const worker = stagingWorker(task, linked ? "after" : "before");
    assert.deepEqual(await once(worker, "exit"), [37]);
    const objects = join(output, "objects");
    const files = await readdir(objects);
    const incoming = files.find((name) => name.startsWith(".incoming-"));
    assert.ok(incoming);
    const stage = join(objects, incoming);
    assert.deepEqual(await readFile(stage), a);
    assert.equal((await stat(stage)).nlink, linked ? 2 : 1);
    // Damage the abandoned file with a same-size, valid but different PNG.
    // After link() this changes the supposedly complete object too.
    await writeFile(stage, b);
    const retry = await openLocalLibrary(output);
    try {
      assert.deepEqual(retry.list(), []);
      assert.ok(retry.hasPendingCopy(id));
      if (linked) {
        assert.deepEqual(await runQueuedCopies(task), [{ id, state: "pending", pages: 0 }]);
        assert.ok(retry.hasPendingCopy(id));
        assert.deepEqual(retry.list(), []);
        const digest = files.find((name) => /^[0-9a-f]{64}$/.test(name));
        assert.ok(digest);
        // Explicit operator quarantine, never automatic deletion or repair.
        await rename(join(objects, digest), join(output, "damaged"));
      }
      assert.deepEqual(await runQueuedCopies(task), [{ id, state: "saved", pages: 2 }]);
      assert.deepEqual(retry.pendingCopies(), []);
      assert.deepEqual(await retry.read(1), a);
      assert.deepEqual(await retry.read(2), b);
      assert.deepEqual(await readFile(stage), b);
    } finally {
      retry.close();
    }
  });
}

async function afterFirstStage(
  t: TestContext,
  source: string,
  objects: string,
  inspect: (path: string) => Promise<void>,
) {
  const probe = await openFile(join(source, names[0]), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const sync = prototype.sync;
  t.mock.method(
    prototype,
    "sync",
    async function (this: FileHandle) {
      await sync.call(this);
      const files = (await readdir(objects)).filter((name) => name.startsWith(".incoming-"));
      assert.equal(files.length, 1);
      assert.match(files[0], /^\.incoming-/);
      await inspect(join(objects, files[0]));
    },
    { times: 1 },
  );
}

test("a restarting worker leaves an active stage and unrelated incoming names alone", async (t) => {
  const { db, source, output } = await fixture(t);
  const objects = join(output, "objects");
  const other = join(objects, ".incoming-" + randomUUID());
  const alias = join(objects, ".incoming-" + randomUUID());
  try {
    const id = await db.queueCopy(["b.png"]);
    await afterFirstStage(t, source, objects, async (active) => {
      await writeFile(other, "unrelated");
      await link(other, alias);
      // Old timestamps and UUID-shaped names cannot establish abandonment.
      for (const path of [other, active]) await utimes(path, 1, 1);
      assert.deepEqual(await runQueuedCopies({ directory: output, source }), [
        { id, state: "saved", pages: 1 },
      ]);
      assert.deepEqual(await readFile(active), a);
      assert.equal(await readFile(other, "utf8"), "unrelated");
      assert.equal(await readFile(alias, "utf8"), "unrelated");
    });
    assert.equal(await db.ingest(["a.png"], "copy"), 1);
    assert.deepEqual(await db.read(1), b);
    assert.deepEqual(await db.read(2), a);
  } finally {
    db.close();
  }
});

// A replacement regular file exercises capacity handling without symlink privileges.
for (const outcome of ["successful", "failed", "ENOSPC"]) {
  test(`never publish or unlink a swapped staging file after ${outcome} sync`, async (t) => {
    const { db, source, output } = await fixture(t);
    const objects = join(output, "objects");
    let replaced = "";
    try {
      const id = await db.queueCopy(["a.png"]);
      await afterFirstStage(t, source, objects, async (active) => {
        await rename(active, active + ".moved");
        await writeFile(active, b);
        replaced = active;
        if (outcome === "ENOSPC")
          throw Object.assign(Error("Injected capacity failure"), { code: "ENOSPC" });
        if (outcome === "failed") throw Error("Injected sync failure");
      });
      if (outcome === "ENOSPC") await assert.rejects(db.resumeCopy(id), { code: "ENOSPC" });
      else await assert.rejects(db.resumeCopy(id), /staging file changed/i);
      assert.ok(replaced);
      assert.deepEqual(await readFile(replaced), b);
      assert.deepEqual(await readFile(replaced + ".moved"), a);
      assert.equal((await readdir(objects)).length, 2);
      assert.deepEqual(db.list(), []);
      assert.ok(db.hasPendingCopy(id));
      assert.equal(await db.resumeCopy(id), 1);
      assert.deepEqual(await db.read(1), a);
      assert.deepEqual(await readFile(replaced), b);
    } finally {
      db.close();
    }
  });
}

test(
  "replaced stage links cannot hide a capacity failure from other queued work",
  { skip: process.platform === "win32" },
  async (t) => {
    const { db, source, output } = await fixture(t);
    const objects = join(output, "objects");
    let stage = "";
    try {
      const id = await db.queueCopy(["a.png"]);
      await afterFirstStage(t, source, objects, async (active) => {
        stage = active;
        await rename(active, active + ".moved");
        symlinkSync(active + ".moved", active);
        throw Object.assign(Error("Injected capacity failure"), { code: "ENOSPC" });
      });
      await assert.rejects(db.resumeCopy(id), { code: "ENOSPC" });
      assert.equal(await readlink(stage), stage + ".moved");
      assert.deepEqual(await readFile(stage + ".moved"), a);
      assert.deepEqual(db.list(), []);
      assert.ok(db.hasPendingCopy(id));
      assert.equal(await db.resumeCopy(id), 1);
      assert.deepEqual(await db.read(1), a);
    } finally {
      db.close();
    }
  },
);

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

test("a changed host queue cannot publish even a matching prefix before reinspection", async (t) => {
  const { db, output, source } = await fixture(t);
  try {
    const first = await db.queueCopy(["a.png"]);
    const old = await db.queueCopy(["b.png"]);
    const task = { directory: output, source };
    assert.equal(db.cancelCopy(old), 1);
    const next = await db.queueCopy(["b.png"]);
    for (const expectedIds of [[first, old], [next, first], []]) {
      await assert.rejects(runQueuedCopies({ ...task, expectedIds }), /copy queue changed/i);
    }
    assert.deepEqual(db.pendingCopies().map((row) => row.id), [first, next]);
    assert.deepEqual(db.list(), []);
    assert.deepEqual(await readdir(join(output, "objects")), []);
    assert.deepEqual(await runQueuedCopies({ ...task, expectedIds: [first, next] }), [
      { id: first, state: "saved", pages: 1 },
      { id: next, state: "saved", pages: 1 },
    ]);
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

test("a catalog failure pauses this worker snapshot and a restart drains untouched jobs", async (t) => {
  const { source, output, db } = await fixture(t);
  const task = { directory: output, source };
  const sql = new DatabaseSync(join(output, "catalog.sqlite"));
  try {
    const first = await db.queueCopy(["a.png"]);
    const second = await db.queueCopy(["b.png"]);
    // Fail only the first write. If the worker keeps draining, b.png would publish.
    sql.exec(`CREATE TRIGGER pause BEFORE INSERT ON history WHEN NEW.name='a.png'
      BEGIN SELECT RAISE(ABORT, 'private catalog detail'); END`);
    const events: unknown[] = [];
    const results = await runQueuedCopies(task, undefined, (event) => {
      events.push(event);
    });
    assert.deepEqual(results, [
      { id: first, state: "pending", pages: 0, blockedBy: "catalog" },
    ]);
    assert.deepEqual(events, [
      { job: 1, jobs: 2, state: "preparing", pages: 1, total: 1 },
      { job: 1, jobs: 2, state: "pending", pages: 0, total: 1, blockedBy: "catalog" },
    ]);
    assert.equal(db.list().length, 0);
    assert.deepEqual(db.pendingCopies().map((row) => row.id), [first, second]);
    sql.exec("DROP TRIGGER pause");
    assert.deepEqual(await runQueuedCopies(task), [
      { id: first, state: "saved", pages: 1 },
      { id: second, state: "saved", pages: 1 },
    ]);
    assert.deepEqual(await db.read(1), a);
    assert.deepEqual(await db.read(2), b);
    assert.deepEqual(db.pendingCopies(), []);
  } finally {
    sql.close();
    db.close();
  }
});

test("abort after staging preserves an earlier copy, unrelated names and a retryable request", async (t) => {
  const { db, source, output } = await fixture(t);
  const objects = join(output, "objects");
  const other = join(objects, ".incoming-" + randomUUID());
  const controller = new AbortController();
  try {
    await db.ingest(["a.png"], "copy");
    await writeFile(join(source, "a.png"), b);
    const id = await db.queueCopy(["a.png"]);
    let stage = "";
    await afterFirstStage(t, source, objects, async (active) => {
      stage = active;
      assert.deepEqual(await readFile(active), b);
      await writeFile(other, "unrelated");
      controller.abort();
    });
    await assert.rejects(db.resumeCopy(id, controller.signal), { name: "AbortError" });
    assert.ok(stage);
    await assert.rejects(readFile(stage), { code: "ENOENT" });
    assert.equal(await readFile(other, "utf8"), "unrelated");
    assert.ok(db.hasPendingCopy(id));
    assert.deepEqual(await db.read(1), a);
    assert.equal(await db.resumeCopy(id), 1);
    assert.deepEqual(await db.read(1), a);
    assert.deepEqual(await db.read(2), b);
    assert.equal(await readFile(other, "utf8"), "unrelated");
  } finally {
    db.close();
  }
});

test("a nested folder replaced by a junction cannot publish a queued copy", async (t) => {
  const { db, source } = await fixture(t);
  const folder = join(source, "chapter");
  const moved = folder + "-moved";
  try {
    await mkdir(folder);
    await writeFile(join(folder, "b.png"), b);
    const id = await db.queueCopy(["a.png", "chapter/b.png"]);
    await assert.rejects(
      db.resumeCopy(id, undefined, (done) => {
        if (done !== 2) return;
        // Both root and leaf identities are unchanged through the junction.
        renameSync(folder, moved);
        symlinkSync(moved, folder, "junction");
      }),
      /source changed/i,
    );
    assert.deepEqual(db.list(), []);
    assert.ok(db.hasPendingCopy(id));
    unlinkSync(folder);
    renameSync(moved, folder);
    assert.equal(await db.resumeCopy(id), 2);
    assert.deepEqual(await db.read(2), b);
  } finally {
    db.close();
  }
});

test("a progress callback cannot truncate a direct import selection", async (t) => {
  const { db } = await fixture(t);
  try {
    const selection = names.slice();
    const saved = await db.ingest(selection, "copy", undefined, () => selection.pop());
    assert.equal(saved, 2);
    assert.deepEqual(await db.read(1), a);
    assert.deepEqual(await db.read(2), b);
  } finally {
    db.close();
  }
});

test("a rejected progress notification cannot undo a saved copy or mask an explicit stop", async (t) => {
  const { db } = await fixture(t);
  try {
    const id = await db.queueCopy(names);
    const stop = Error("Stop before commit");
    await assert.rejects(
      db.resumeCopy(id, undefined, () => {
        throw stop;
      }),
      stop,
    );
    assert.ok(db.hasPendingCopy(id));
    assert.deepEqual(db.list(), []);

    const events: number[] = [];
    let disconnect!: () => void;
    const closed = new Promise<void>((resolve) => {
      disconnect = resolve;
    });
    const saved = await db.resumeCopy(id, undefined, async (done) => {
      events.push(done);
      await closed;
      throw Error("Progress view disconnected");
    });
    disconnect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events, [1, 2]);
    assert.equal(saved, 2);
    assert.deepEqual(db.pendingCopies(), []);
    assert.deepEqual(await db.read(1), a);
    assert.deepEqual(await db.read(2), b);
  } finally {
    db.close();
  }
});

test("a missing chapter pauses its job, but losing the volume pauses the whole drain", async (t) => {
  const { db, source, output } = await fixture(t);
  const parent = join(source, "本📚");
  const task = { directory: output, source };
  const page = "本📚/章/絵.png";
  try {
    await mkdir(join(parent, "章"), { recursive: true });
    await writeFile(join(source, page), b);
    const first = await db.queueCopy(["a.png", page]);
    const second = await db.queueCopy(["b.png"]);
    await rename(source, source + "-away");
    const statuses: unknown[] = [];
    assert.deepEqual(await runQueuedCopies(task, undefined, (status) => {
      statuses.push(status);
    }), [{ id: first, state: "pending", pages: 0, blockedBy: "storage" }]);
    assert.deepEqual(statuses, [
      { job: 1, jobs: 2, state: "pending", pages: 0, total: 2, blockedBy: "storage" },
    ]);
    assert.deepEqual(db.pendingCopies().map((row) => row.id), [first, second]);
    await rename(source + "-away", source);
    await rename(parent, parent + "-away");
    assert.deepEqual(await runQueuedCopies(task), [
      { id: first, state: "pending", pages: 0 },
      { id: second, state: "saved", pages: 1 },
    ]);
    assert.deepEqual(db.list().map((row) => row.name), ["b.png"]);
    assert.equal((await readdir(join(output, "objects"))).length, 1);
    await rename(parent + "-away", parent);
    await assert.rejects(
      db.resumeCopy(first, undefined, (done) => {
        if (done === 1) renameSync(parent, parent + "-away");
      }),
      { code: "ENOENT" },
    );
    assert.ok(db.hasPendingCopy(first));
    assert.deepEqual(db.list().map((row) => row.name), ["b.png"]);
    await rename(parent + "-away", parent);
    assert.deepEqual(await runQueuedCopies(task), [{ id: first, state: "saved", pages: 2 }]);
    assert.deepEqual(db.pendingCopies(), []);
    assert.deepEqual(await db.read(2), a);
    assert.deepEqual(await db.read(3), b);
  } finally {
    db.close();
  }
});

test("resuming rejects an invalid plan before staging the first image and permits a repaired retry", async (t) => {
  const { output, source, db, cleanup } = await fixture(t);
  cleanup(() => db.close());
  await db.ingest(names, "reference");
  const id = await db.queueCopy(names);
  const edit = new DatabaseSync(join(output, "catalog.sqlite"));
  cleanup(() => edit.close());
  // A rejected SQL value must never be coerced into this real filename.
  await writeFile(join(source, "null"), b);
  edit.exec("CREATE TEMP TABLE original AS SELECT * FROM copy_queue");
  for (const change of [
    "name=name||char(0)||'alias'",
    "name=hex(zeroblob(65537)),prior=NULL",
    "name='../b.png'",
    "digest=digest||char(0)||'alias'",
    "digest=hex(zeroblob(65537))",
    "prior=1",
    "prior=0",
    "prior=17",
    "prior=9223372036854775807",
  ]) {
    edit.exec("UPDATE copy_queue SET " + change + " WHERE name='b.png'");
    let copied = 0;
    await assert.rejects(
      db.resumeCopy(id, undefined, () => copied++),
      /invalid queued copy/i,
    );
    assert.equal(copied, 0, change);
    assert.deepEqual(await readdir(join(output, "objects")), []);
    assert.equal(db.pendingCopies()[0].pages, 2);
    edit.exec("DELETE FROM copy_queue; INSERT INTO copy_queue SELECT * FROM original");
  }
  assert.equal(await db.resumeCopy(id), 2);
  assert.deepEqual(db.pendingCopies(), []);
});

test("queue summaries and resume reject broken job keys without consuming a valid prefix", async (t) => {
  const { output, db, cleanup } = await fixture(t);
  cleanup(() => db.close());
  await db.queueCopy([names[0]]);
  await db.queueCopy([names[1]]);
  const edit = new DatabaseSync(join(output, "catalog.sqlite"));
  cleanup(() => edit.close());
  const rename = edit.prepare("UPDATE copy_queue SET id=? WHERE name=?");
  rename.run("Batch", names[0]);
  for (const id of ["", "Batch\0suffix", "x".repeat(131073)]) {
    rename.run(id, names[1]);
    assert.throws(() => db.pendingCopies(), /invalid queued copy/i);
    await assert.rejects(db.resumeCopy(id), /invalid queued copy/i);
    assert.equal(db.hasPendingCopy("Batch"), true);
    assert.deepEqual(db.list(), []);
  }
  rename.run("batch", names[1]);
  assert.deepEqual(
    db.pendingCopies().map((job) => job.id),
    ["Batch", "batch"],
  );
  assert.equal(await db.resumeCopy("batch"), 1);
  assert.deepEqual(
    db.pendingCopies().map((job) => job.id),
    ["Batch"],
  );
  assert.equal(await db.resumeCopy("Batch"), 1);
});

test("a same-size job replaced during staging survives without publishing the stale plan", async (t) => {
  const { output, db, cleanup } = await fixture(t);
  cleanup(() => db.close());
  await db.ingest(names, "reference");
  const id = await db.queueCopy(names);
  const edit = new DatabaseSync(join(output, "catalog.sqlite"));
  cleanup(() => edit.close());
  edit.exec("CREATE TEMP TABLE original AS SELECT rowid AS position, * FROM copy_queue");
  const plan = () =>
    edit.prepare("SELECT id,name,digest,prior FROM copy_queue ORDER BY rowid").all();
  const before = db.list();
  for (const change of [
    "name='c.png',prior=NULL",
    "digest=(SELECT digest FROM original WHERE name='a.png')",
    "prior=NULL",
    "rowid=0",
  ]) {
    let replacement: ReturnType<typeof plan> | undefined;
    await assert.rejects(
      db.resumeCopy(id, undefined, (done) => {
        if (done !== 2) return;
        edit.exec("UPDATE copy_queue SET " + change + " WHERE name='b.png'");
        replacement = plan();
      }),
      /queued copy.*changed/i,
    );
    assert.ok(replacement);
    assert.deepEqual(plan(), replacement);
    assert.deepEqual(db.list(), before);
    edit.exec(
      "DELETE FROM copy_queue; INSERT INTO copy_queue(rowid,id,name,digest,prior) SELECT * FROM original",
    );
  }
  assert.equal(await db.resumeCopy(id), 2);
  assert.deepEqual(db.pendingCopies(), []);
  assert.deepEqual(
    db.list().map((row) => row.mode),
    ["copy", "copy"],
  );
});
