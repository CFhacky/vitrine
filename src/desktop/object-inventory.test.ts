import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open as openFile,
  type FileHandle,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { runQueuedCopies } from "./copy-worker.ts";
import { openLocalLibrary } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-inventory-"));
  const source = join(root, "source"),
    store = join(root, "store");
  await mkdir(source);
  await mkdir(store);
  const objects = join(store, "objects");
  const open = (offline = false) => openLocalLibrary(store, offline ? undefined : source);
  const db = await open();
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const write = (path: string, id = 0) =>
    writeFile(join(source, path), Buffer.concat([png, Buffer.from([id])]));
  await write("a.png");
  return { db, write, open, objects, store, source };
}

test("offline inventory distinguishes published copies, queued work, and interrupted objects without deleting anything", async (t) => {
  const { db, write, open, objects, source } = await fixture(t);
  await write("b.png");
  await db.ingest(["a.png", "b.png"], "copy");
  await write("a.png", 1);
  await write("b.png", 1);
  await db.ingest(["a.png", "b.png"], "copy");
  await write("waiting.png", 2);
  await write("orphan.png", 3);
  await write("linked.png", 4);
  await db.ingest(["linked.png"], "reference");
  const id = await db.queueCopy(["waiting.png", "b.png"]);
  const first = new AbortController();
  await assert.rejects(
    db.resumeCopy(id, first.signal, () => first.abort()),
    { name: "AbortError" },
  );
  const second = new AbortController();
  await assert.rejects(
    db.ingest(["orphan.png", "linked.png"], "copy", second.signal, (n) => {
      if (n === 2) second.abort();
    }),
    { name: "AbortError" },
  );
  const stage = join(objects, ".incoming-" + randomUUID());
  await writeFile(stage, "busy");
  await writeFile(join(objects, ".incoming-unknown"), "unknown");
  const before = await readdir(objects);
  await rename(source, source + "-offline");
  const offline = await open(true);
  try {
    assert.deepEqual(await offline.inventory(), {
      managed: 2,
      missing: 0,
      queued: 1,
      referenceOnly: 1,
      unreferenced: 1,
      unreferencedBytes: png.length + 1,
      staging: 1,
      other: 1,
    });
    assert.deepEqual(await readdir(objects), before);
    assert.equal(await readFile(stage, "utf8"), "busy");
    assert.deepEqual(await offline.read(1), Buffer.concat([png, Buffer.from([0])]));
    assert.equal(offline.hasPendingCopy(id), true);
  } finally {
    offline.close();
    await rename(source + "-offline", source);
  }
  assert.equal(await db.resumeCopy(id), 1);
  assert.equal(await db.ingest(["orphan.png", "linked.png"], "copy"), 2);
  const after = await db.inventory();
  assert.equal(after.managed, 5);
  assert.equal(after.unreferencedBytes, 0);
  assert.equal(after.queued, 0);
});

test("duplicate revisions count once when a managed file goes missing and non-files are ignored", async (t) => {
  const { db, write, objects, source } = await fixture(t);
  await write("b.png");
  await db.ingest(["a.png", "b.png"], "copy");
  const path = join(objects, String(db.list()[0].digest));
  await unlink(path);
  if (process.platform === "win32") await mkdir(path);
  else await symlink(join(source, "a.png"), path);
  await mkdir(join(objects, "a".repeat(64)));
  const report = await db.inventory();
  assert.equal(report.missing, 1);
  assert.equal(report.managed, 0);
  assert.equal(report.other, 2);
  assert.equal(report.unreferenced, 0);
});

test("cancelled or racing inventory returns no partial or stale result", async (t) => {
  const { db, open, objects } = await fixture(t);
  const one = await db.queueCopy(["a.png"]);
  const two = await db.queueCopy(["a.png"]);
  const cancelled = new AbortController();
  const scan = db.inventory(cancelled.signal);
  cancelled.abort();
  await assert.rejects(scan, { name: "AbortError" });
  const offline = await open(true);
  try {
    const same = db.inventory();
    db.cancelCopy(one);
    await assert.rejects(same, /Could not inventory/);
    const other = offline.inventory();
    db.cancelCopy(two);
    await assert.rejects(other, /Could not inventory/);
    await rename(objects, objects + "-old");
    await mkdir(objects);
    await assert.rejects(offline.inventory(), /Could not inventory/);
  } finally {
    offline.close();
  }
});

test("malformed catalog claims fail closed without echoing local data", async (t) => {
  const { db, store } = await fixture(t);
  await db.ingest(["a.png"], "copy");
  const external = new DatabaseSync(join(store, "catalog.sqlite"));
  try {
    external.exec("UPDATE history SET digest='private-name'");
  } finally {
    external.close();
  }
  await assert.rejects(
    db.inventory(),
    (e: Error) =>
      /^Could not inventory/.test(e.message) &&
      !e.message.includes("private-name") &&
      !e.message.includes(store),
  );
});

test("worker exit after publishing one digest leaves it claimed until cancellation or retry", async (t) => {
  const { db, write, open, store, source, objects } = await fixture(t);
  await write("b.png", 1);
  const task = { directory: store, source };
  const id = await db.queueCopy(["a.png", "b.png"]);
  const other = await db.queueCopy(["a.png"]);
  // Exit inside the real worker, before it can reach the SQLite transaction.
  // Stopping from the parent after notification races the worker's next page.
  const worker = new Worker(
    `
    const {parentPort}=require("node:worker_threads");
    const post=parentPort.postMessage.bind(parentPort);
    parentPort.postMessage=(message)=>{
      if (message.status.state==="preparing" && message.status.pages===1) process.exit(37);
      post(message);
    };
    import(${JSON.stringify(new URL("./copy-worker.ts", import.meta.url).href)});
  `,
    {
      eval: true,
      workerData: {
        ...task,
        role: "vitrine-copy-worker",
        reporting: true,
        stopFlag: new Int32Array(new SharedArrayBuffer(4)),
      },
    },
  );
  assert.deepEqual(await once(worker, "exit"), [37]);
  const offline = await open(true);
  try {
    const files = await readdir(objects);
    assert.equal(files.length, 1);
    assert.deepEqual(offline.list(), []);
    assert.equal((await offline.inventory()).queued, 1);
    assert.equal(db.cancelCopy(other), 1);
    assert.equal((await offline.inventory()).queued, 1);
    assert.equal(db.cancelCopy(id), 2);
    const released = await offline.inventory();
    assert.equal(released.queued, 0);
    assert.equal(released.unreferenced, 1);
    assert.equal(released.unreferencedBytes, png.length + 1);
    assert.deepEqual(await readdir(objects), files);
    const retry = await db.queueCopy(["a.png", "b.png"]);
    assert.deepEqual(await runQueuedCopies(task), [{ id: retry, state: "saved", pages: 2 }]);
    const restored = await offline.inventory();
    assert.equal(restored.managed, 2);
    assert.equal(restored.unreferenced, 0);
    assert.deepEqual(await offline.read(1), await readFile(join(source, "a.png")));
    assert.deepEqual(await offline.read(2), await readFile(join(source, "b.png")));
  } finally {
    offline.close();
  }
});

test("same-content repair restores all missing aliases without issuing new revisions", async (t) => {
  const { db, open, objects, source, store, write } = await fixture(t);
  await write("b.png");
  await db.ingest(["a.png", "b.png"], "copy");
  const before = db.list();
  const path = join(objects, String(before[0].digest));
  const offline = await open(true);
  try {
    for (const queued of [false, true]) {
      await unlink(path);
      assert.equal((await offline.inventory()).missing, 1);
      if (queued) {
        const id = await db.queueCopy(["a.png"]);
        assert.deepEqual(await runQueuedCopies({ directory: store, source }), [
          { id, state: "saved", pages: 0 },
        ]);
      } else assert.equal(await db.ingest(["a.png"], "copy"), 0);
      assert.deepEqual(offline.list(), before);
      const restored = await offline.inventory();
      assert.equal(restored.missing, 0);
      assert.equal(restored.managed, 1);
      for (const row of before)
        assert.deepEqual(
          await offline.read(Number(row.revision)),
          await readFile(join(source, String(row.name))),
        );
    }
    await writeFile(path, "corrupt");
    await assert.rejects(db.ingest(["a.png"], "copy"), /checksum/);
    assert.equal(await readFile(path, "utf8"), "corrupt");
  } finally {
    offline.close();
  }
});

test("offline checksum scan distinguishes unique historical copies, damage, unreadable files and gaps", async (t) => {
  const { db, open, source, objects, write } = await fixture(t);
  await db.ingest(["a.png"], "copy");
  const older = join(objects, String(db.list()[0].digest));
  await write("a.png", 1);
  await write("alias.png", 1);
  await write("empty.png", 2);
  await write("missing.png", 3);
  await write("reference.png", 4);
  await db.ingest(["a.png", "alias.png", "empty.png", "missing.png"], "copy");
  await db.ingest(["reference.png"], "reference");
  const objectFor = (name: string) =>
    join(objects, String(db.list().find((row) => row.name === name)?.digest));
  const bad = Buffer.concat([png, Buffer.from([5])]);
  await writeFile(older, bad);
  await writeFile(objectFor("empty.png"), "");
  await unlink(objectFor("missing.png"));
  await writeFile(objectFor("reference.png"), "ignore");
  await writeFile(join(objects, "c".repeat(64)), "unknown");
  await rm(source, { recursive: true });
  const offline = await open(true);
  try {
    const metadata = await offline.inventory();
    assert.equal("verified" in metadata, false);
    const progress: number[] = [];
    const report = await offline.verifyCopies(undefined, (n) => progress.push(n));
    assert.deepEqual(progress, [1, 2, 3]);
    assert.deepEqual(report, {
      managed: 3,
      missing: 1,
      queued: 0,
      referenceOnly: 1,
      staging: 0,
      other: 0,
      unreferenced: 1,
      unreferencedBytes: 7,
      verified: 1,
      mismatched: 1,
      unreadable: 1,
    });
    assert.deepEqual(await offline.inventory(), metadata);
    assert.deepEqual(await readFile(older), bad);
  } finally {
    offline.close();
  }
});

test("checksums use one bounded buffer and honor cancellation between chunks", async (t) => {
  const { db, source, write } = await fixture(t);
  await writeFile(join(source, "large.png"), Buffer.concat([png, Buffer.alloc(1024 * 1024, 7)]));
  await write("b.png", 1);
  await db.ingest(["a.png", "b.png", "large.png"], "copy");
  const probe = await openFile(join(source, "a.png"), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const read = prototype.read;
  const buffers = new Set<Buffer>();
  const controller = new AbortController();
  let calls = 0,
    abortedAt = 0;
  t.mock.method(
    prototype,
    "read",
    async function (
      this: FileHandle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      const result = await Reflect.apply(read, this, [buffer, offset, length, position]);
      calls++;
      buffers.add(buffer);
      if (length === 256 * 1024 && !controller.signal.aborted) {
        abortedAt = calls;
        controller.abort();
      }
      return result;
    },
  );
  await db.inventory();
  assert.equal(calls, 0);
  await assert.rejects(db.verifyCopies(controller.signal), { name: "AbortError" });
  assert.ok(abortedAt > 0);
  assert.equal(calls, abortedAt);
  buffers.clear();
  const retry = await db.verifyCopies(undefined, async () => {
    throw Error("window closed");
  });
  assert.equal(retry.verified, 3);
  assert.equal(buffers.size, 1);
  assert.equal([...buffers][0].length, 256 * 1024);
});

test("verification rejects concurrent changes and storage failure without host details", async (t) => {
  const { db, source } = await fixture(t);
  await db.ingest(["a.png"], "copy");
  const id = await db.queueCopy(["a.png"]);
  await assert.rejects(
    db.verifyCopies(undefined, () => db.cancelCopy(id)),
    /Could not inventory/,
  );
  const probe = await openFile(join(source, "a.png"), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  t.mock.method(
    prototype,
    "read",
    async () => {
      throw Object.assign(Error(source), { code: "EIO" });
    },
    { times: 1 },
  );
  await assert.rejects(
    db.verifyCopies(),
    (e: Error) => /^Could not inventory/.test(e.message) && !e.message.includes(source),
  );
  assert.equal((await db.verifyCopies()).verified, 1);
});

test("a read error followed by a close error stops verification before the next object", async (t) => {
  const { db, source, write } = await fixture(t);
  await write("b.png", 1);
  await db.ingest(["a.png", "b.png"], "copy");
  const probe = await openFile(join(source, "a.png"), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const handles: FileHandle[] = [];
  const progress: number[] = [];
  const hook = t.mock.method(prototype, "read", async function (this: FileHandle) {
    handles.push(this);
    const close = this.close.bind(this);
    this.close = async () => {
      await close();
      throw Object.assign(Error(source), { code: "EBADF" });
    };
    throw Object.assign(Error(source), { code: "EIO" });
  });
  await assert.rejects(
    db.verifyCopies(undefined, (n) => progress.push(n)),
    (error: Error) => /^Could not inventory/.test(error.message) && !error.message.includes(source),
  );
  hook.mock.restore();
  assert.equal(handles.length, 1);
  assert.equal(handles[0].fd, -1);
  assert.deepEqual(progress, []);
  assert.equal((await db.verifyCopies()).verified, 2);
});

for (const table of ["history", "copy_queue"] as const) {
  test("large " + table + " scans yield to cancellation before processing the tail", async (t) => {
    const { db, store } = await fixture(t);
    if (table === "copy_queue") await db.queueCopy(["a.png"]);
    const writer = new DatabaseSync(join(store, "catalog.sqlite"));
    try {
      // A bad final claim makes it observable if a pending stop was starved
      // by reading every row synchronously before returning to the event loop.
      const insert =
        table === "history"
          ? "INSERT INTO history(name,digest,mode,bytes,width,height) SELECT 'p',digest,'copy',1,1,1 FROM data"
          : "INSERT INTO copy_queue(id,name,digest) SELECT 'job','p'||x,digest FROM data";
      writer.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4097),
        data(x,digest) AS (SELECT x, CASE WHEN x=4097 THEN 'invalid' ELSE printf('%064x',x) END FROM n)
        ${insert}`);
      for (const scan of [db.inventory, db.verifyCopies]) {
        const stop = new AbortController();
        setImmediate(() => stop.abort());
        await assert.rejects(scan(stop.signal), { name: "AbortError" });
        await assert.rejects(scan(), /Could not inventory/);
      }
      writer.exec(`DELETE FROM ${table} WHERE digest='invalid'`);
      // A cursor rounded to a JS number would skip or repeat rows here.
      writer.exec(`UPDATE ${table} SET rowid=rowid+9007199254740992`);
      const report = await db.inventory();
      assert.equal(report.missing, table === "history" ? 4096 : 0);
    } finally {
      writer.close();
    }
  });
}
