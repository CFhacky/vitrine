import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openLocalLibrary } from "./local-library.ts";
import { storageFailure } from "./storage-failure.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function setup(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "vitrine-stage-"));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const source = join(base, "source"),
    root = join(base, "root"),
    dest = join(base, "snapshot # 25%");
  for (const path of [source, root, dest]) await mkdir(path);
  for (const name of ["a.png", "b.png"]) await writeFile(join(source, name), png);
  return {
    source,
    root,
    dest,
    writer: await openLocalLibrary(root, source),
    cleanup: (fn: () => unknown) => closers.push(fn),
  };
}

test("disconnected v1 snapshot is complete without binding, migration or staging sidecars", async (t) => {
  const { root, source, dest, writer, cleanup } = await setup(t);
  await writer.ingest(["a.png"], "copy");
  writer.close();
  const old = new DatabaseSync(join(root, "catalog.sqlite"));
  old.exec("DROP TABLE source_binding; PRAGMA user_version=1");
  old.close();
  const offline = await openLocalLibrary(root);
  cleanup(() => offline.close());
  const { directory } = await offline.snapshot(dest);
  assert.deepEqual((await readdir(directory)).sort(), ["catalog.sqlite", "objects"]);
  // A failed reattachment must leave both catalogs unbound and readable.
  await writeFile(join(source, "a.png"), Buffer.concat([png, Buffer.from("changed")]));
  await assert.rejects(openLocalLibrary(directory, source), /v1 source/);
  for (const folder of [root, directory]) {
    const view = new DatabaseSync(join(folder, "catalog.sqlite"), { readOnly: true });
    try {
      assert.equal(view.prepare("PRAGMA user_version").get()?.user_version, 1);
      assert.equal(
        view
          .prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('copy_queue','source_binding')")
          .get(),
        undefined,
      );
    } finally {
      view.close();
    }
  }
  const saved = await openLocalLibrary(directory);
  try {
    assert.deepEqual(await saved.read(1), png);
  } finally {
    saved.close();
  }
});

test(
  "a queue-only backup honours cancellation at the final directory flush and retries intact",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { dest, writer, source, cleanup } = await setup(t);
    cleanup(() => writer.close());
    const job = await writer.queueCopy(["a.png", "b.png"]);
    const stop = new AbortController();
    const handle = await open(dest, "r");
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    const hook = t.mock.method(prototype, "sync", async function (this: FileHandle) {
      await sync.call(this);
      if ((await this.stat()).isDirectory()) stop.abort();
    });
    await assert.rejects(writer.snapshot(dest, { signal: stop.signal }), { name: "AbortError" });
    hook.mock.restore();
    const [partial] = await readdir(dest);
    assert.deepEqual((await readdir(join(dest, partial))).sort(), [".pending.sqlite", "objects"]);
    const { directory, queued, objects } = await writer.snapshot(dest);
    assert.equal(queued, 2);
    assert.equal(objects, 0);
    const restored = await openLocalLibrary(directory, source, "resume");
    try {
      assert.equal(await restored.resumeCopy(job), 2);
      assert.ok(writer.hasPendingCopy(job));
      assert.equal(writer.list().length, 0);
    } finally {
      restored.close();
    }
  },
);

test("a replaced staging index or existing recovery sidecar prevents publication and survives cleanup", async (t) => {
  const { writer, dest, cleanup } = await setup(t);
  cleanup(() => writer.close());
  await writer.ingest(["a.png"], "copy");
  for (const name of [
    ".pending.sqlite",
    ".pending.sqlite-wal",
    "catalog.sqlite-wal",
    "catalog.sqlite-journal",
    "catalog.sqlite-shm",
  ]) {
    const earlier = await readdir(dest);
    let folder = "";
    const replace = () => {
      folder = join(
        dest,
        readdirSync(dest).find((n) => !earlier.includes(n))!,
      );
      const file = join(folder, name);
      if (name === ".pending.sqlite") renameSync(file, file + ".moved");
      writeFileSync(file, "other writer", { flag: "wx" });
    };
    let opendirHook: ReturnType<typeof t.mock.method> | undefined;
    if (name === ".pending.sqlite") {
      // On Windows NTFS, renameSync cannot move .pending.sqlite while the read-only
      // inspection handle is still open inside onCopy. Intercept opendir, which runs
      // immediately after copied.close() and before the final publication check.
      const realOpendir = promises.opendir;
      opendirHook = t.mock.method(
        promises,
        "opendir",
        async (...args: Parameters<typeof realOpendir>) => {
          const dir = await realOpendir(...args);
          if (String(args[0]).startsWith(dest)) replace();
          return dir;
        },
      );
      syncBuiltinESMExports();
    }
    try {
      await assert.rejects(
        writer.snapshot(dest, name === ".pending.sqlite" ? undefined : { onCopy: replace }),
        /catalog changed|recovery file/i,
      );
    } finally {
      if (opendirHook) {
        opendirHook.mock.restore();
        syncBuiltinESMExports();
      }
    }
    assert.equal(await readFile(join(folder, name), "utf8"), "other writer");
    assert.ok(!(await readdir(folder)).includes("catalog.sqlite"));
  }
});

function interruptSnapshot(root: string, dest: string, point: "object" | "link") {
  // No finally, connection close or cleanup in the isolated child.
  const entry = new URL("./local-library.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import {openLocalLibrary} from ${JSON.stringify(entry)};
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    const stop = () => {
      if (process.platform === "win32") process.exit(37);
      process.kill(process.pid, "SIGKILL");
    };
    const link = fs.link;
    fs.link = async (...args) => {
      await link(...args);
      if (args[0].endsWith(".pending.sqlite")) stop();
    };
    syncBuiltinESMExports();
    const book = await openLocalLibrary(process.argv[1]);
    await book.snapshot(process.argv[2], {onCopy(n) {
      if (n === 1 && process.argv[3] === "object") stop();
    }});`,
      root,
      dest,
      point,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.ifError(child.error);
  if (process.platform === "win32") assert.equal(child.status, 37, child.stderr);
  else assert.equal(child.signal, "SIGKILL", child.stderr);
}

test("an exit immediately after linking the catalog leaves a complete offline copy", async (t) => {
  const { source, root, dest, writer } = await setup(t);
  const other = Buffer.concat([png, Buffer.from("second")]);
  await writeFile(join(source, "b.png"), other);
  await writer.ingest(["a.png", "b.png"], "copy");
  const job = await writer.queueCopy(["a.png", "b.png"]);
  writer.close();
  interruptSnapshot(root, dest, "link");
  const [name] = await readdir(dest);
  const saved = join(dest, name);
  assert.ok((await readdir(saved)).includes(".pending.sqlite"));
  for (const folder of [root, saved]) {
    const db = new DatabaseSync(join(folder, "catalog.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    } finally {
      db.close();
    }
    const reader = await openLocalLibrary(folder);
    try {
      assert.deepEqual(await reader.read(1), png);
      assert.deepEqual(await reader.read(2), other);
      assert.ok(reader.hasPendingCopy(job));
    } finally {
      reader.close();
    }
  }
});

test("a killed snapshot process leaves no usable partial catalog and a separate retry restores all managed bytes", async (t) => {
  const { source, root, dest, writer, cleanup } = await setup(t);
  const other = Buffer.concat([png, Buffer.from("second")]);
  await writeFile(join(source, "b.png"), other);
  await writer.ingest(["a.png", "b.png"], "copy");
  const job = await writer.queueCopy(["a.png"]);
  const original = writer.list();
  writer.close();

  interruptSnapshot(root, dest, "object");
  const [stopped] = await readdir(dest);
  const partial = join(dest, stopped);
  const staged = [".pending.sqlite", "objects"];
  assert.deepEqual((await readdir(partial)).sort(), staged);
  assert.deepEqual(await readdir(join(partial, "objects")), [original[0].digest]);
  await assert.rejects(openLocalLibrary(partial, source), /Missing desktop catalog/);
  await assert.rejects(openLocalLibrary(partial), /unavailable/);

  const live = await openLocalLibrary(root);
  cleanup(() => live.close());
  assert.deepEqual(live.list(), original);
  assert.ok(live.hasPendingCopy(job));
  assert.deepEqual(await live.read(1), png);
  assert.deepEqual(await live.read(2), other);
  const destination = join(dest, "retry");
  await mkdir(destination);
  const { directory, objects } = await live.snapshot(destination);
  assert.equal(objects, 2);
  const recovered = await openLocalLibrary(directory);
  cleanup(() => recovered.close());
  assert.deepEqual(recovered.list(), original);
  assert.ok(recovered.hasPendingCopy(job));
  assert.deepEqual(await recovered.read(1), png);
  assert.deepEqual(await recovered.read(2), other);
  assert.deepEqual((await readdir(partial)).sort(), staged);
});

for (const change of ["append", "prune history", "remove object"]) {
  test("snapshot pins managed bytes through a concurrent catalog change: " + change, async (t) => {
    const { writer, root, source, dest, cleanup } = await setup(t);
    cleanup(() => writer.close());
    const second = Buffer.concat([png, Buffer.from("second")]);
    await writeFile(join(source, "b.png"), second);
    await writer.ingest(["a.png", "b.png"], "copy");
    const before = writer.list();
    const backup = writer.snapshot(dest, {
      onCopy(n) {
        if (n !== 1) return;
        // The second writer appends a revision using a previously stored object.
        // Simulate catalog maintenance after the SQLite backup was frozen.
        const peer = new DatabaseSync(join(root, "catalog.sqlite"));
        try {
          peer.exec(`BEGIN IMMEDIATE;
        INSERT INTO history(name,digest,mode,bytes,width,height)
        SELECT 'b.png',digest,mode,bytes,width,height FROM history WHERE revision=1;`);
          if (change === "prune history") peer.exec("DELETE FROM history WHERE revision=2");
          if (change === "remove object")
            peer.exec("UPDATE history SET mode='reference' WHERE revision=2");
          peer.exec("COMMIT");
        } finally {
          peer.close();
        }
        if (change === "remove object") unlinkSync(join(root, "objects", String(before[1].digest)));
      },
    });
    if (change === "remove object") {
      // Identical input bytes still exist. A managed snapshot must never
      // silently substitute a linked source for a missing managed object.
      await assert.rejects(backup, /ENOENT|unavailable/);
      const [partial] = await readdir(dest);
      assert.ok(!(await readdir(join(dest, partial))).includes("catalog.sqlite"));
    } else {
      const { directory } = await backup;
      const frozen = await openLocalLibrary(directory);
      cleanup(() => frozen.close());
      assert.deepEqual(frozen.list(), before);
      assert.deepEqual(await frozen.read(2), second);
    }
    assert.deepEqual(await writer.read(3), png);
  });
}

test("a second writer's replacement staging file survives final snapshot publication", async (t) => {
  const { writer, dest, cleanup } = await setup(t);
  cleanup(() => writer.close());
  await writer.ingest(["a.png"], "copy");
  // Pause at the asynchronous hard-link completion boundary.
  const link = promises.link;
  const hook = t.mock.method(promises, "link", async (...args: Parameters<typeof link>) => {
    await link(...args);
    if (String(args[0]).endsWith(".pending.sqlite")) {
      unlinkSync(args[0]);
      writeFileSync(args[0], "other writer", { flag: "wx" });
    }
  });
  syncBuiltinESMExports();
  try {
    const { directory } = await writer.snapshot(dest);
    assert.equal(await readFile(join(directory, ".pending.sqlite"), "utf8"), "other writer");
    const saved = await openLocalLibrary(directory);
    try {
      assert.deepEqual(await saved.read(1), png);
    } finally {
      saved.close();
    }
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const fault of ["ENOSPC", "EDQUOT", "abort"]) {
  test(
    "a partial snapshot write with " + fault + " retires only its own stage and can retry",
    async (t) => {
      const { source, writer, dest, cleanup } = await setup(t);
      cleanup(() => writer.close());
      await writer.ingest(["a.png"], "copy");
      const id = await writer.queueCopy(["b.png"]);
      const file = await open(join(source, "a.png"), "r");
      const prototype = Object.getPrototypeOf(file) as FileHandle;
      await file.close();
      const controller = new AbortController();
      const hook = t.mock.method(prototype, "writeFile", async function (this: FileHandle) {
        await this.write(Buffer.from("partial"));
        const [folder] = await readdir(dest);
        writeFileSync(join(dest, folder, "objects", ".incoming-peer"), "other writer", {
          flag: "wx",
        });
        if (fault === "abort") {
          controller.abort();
          controller.signal.throwIfAborted();
        }
        throw Object.assign(Error("synthetic capacity fault"), { code: fault });
      });
      try {
        await assert.rejects(writer.snapshot(dest, { signal: controller.signal }), (error) =>
          fault === "abort"
            ? error instanceof Error && error.name === "AbortError"
            : storageFailure(error) === "capacity",
        );
      } finally {
        hook.mock.restore();
      }
      const [folder] = await readdir(dest);
      const partial = join(dest, folder);
      assert.ok(!(await readdir(partial)).includes("catalog.sqlite"));
      assert.deepEqual(await readdir(join(partial, "objects")), [".incoming-peer"]);
      assert.equal(
        await readFile(join(partial, "objects", ".incoming-peer"), "utf8"),
        "other writer",
      );
      const { directory } = await writer.snapshot(dest);
      assert.notEqual(partial, directory);
      const offline = await openLocalLibrary(directory);
      try {
        assert.deepEqual(await offline.read(1), png);
        assert.ok(offline.hasPendingCopy(id));
        assert.ok(writer.hasPendingCopy(id));
      } finally {
        offline.close();
      }
    },
  );
}

test("the SQLite page limit reports capacity without filling the host disk", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE sample(bytes BLOB); PRAGMA max_page_count=2;");
    assert.throws(
      () => db.exec("INSERT INTO sample VALUES (zeroblob(100000))"),
      (error) => storageFailure(error) === "capacity",
    );
  } finally {
    db.close();
  }
});
