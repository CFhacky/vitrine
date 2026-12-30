import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, renameSync, writeFileSync } from "node:fs";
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

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function setup(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "vitrine-stage-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(base, "source"),
    root = join(base, "root"),
    dest = join(base, "snapshot # 25%");
  for (const path of [source, root, dest]) await mkdir(path);
  for (const name of ["a.png", "b.png"]) await writeFile(join(source, name), png);
  return { source, root, dest, writer: await openLocalLibrary(root, source) };
}

test("disconnected v1 snapshot is complete without binding, migration or staging sidecars", async (t) => {
  const { root, source, dest, writer } = await setup(t);
  await writer.ingest(["a.png"], "copy");
  writer.close();
  const old = new DatabaseSync(join(root, "catalog.sqlite"));
  old.exec("DROP TABLE source_binding; PRAGMA user_version=1");
  old.close();
  const offline = await openLocalLibrary(root);
  t.after(() => offline.close());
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
    const { dest, writer, source } = await setup(t);
    t.after(() => writer.close());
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
  const { writer, dest } = await setup(t);
  t.after(() => writer.close());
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
    await assert.rejects(
      writer.snapshot(dest, {
        onCopy() {
          folder = join(
            dest,
            readdirSync(dest).find((n) => !earlier.includes(n))!,
          );
          const file = join(folder, name);
          if (name === ".pending.sqlite") renameSync(file, file + ".moved");
          writeFileSync(file, "other writer", { flag: "wx" });
        },
      }),
      /catalog changed|recovery file/i,
    );
    assert.equal(await readFile(join(folder, name), "utf8"), "other writer");
    assert.ok(!(await readdir(folder)).includes("catalog.sqlite"));
  }
});

test("a killed snapshot process leaves no usable partial catalog and a separate retry restores all managed bytes", async (t) => {
  const { source, root, dest, writer } = await setup(t);
  const other = Buffer.concat([png, Buffer.from("second")]);
  await writeFile(join(source, "b.png"), other);
  await writer.ingest(["a.png", "b.png"], "copy");
  const job = await writer.queueCopy(["a.png"]);
  const original = writer.list();
  writer.close();

  // Stop between verified objects. No finally, connection close or cleanup.
  const entry = new URL("./local-library.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import {openLocalLibrary} from ${JSON.stringify(entry)};
    const book = await openLocalLibrary(process.argv[1]);
    await book.snapshot(process.argv[2], {onCopy(n) {
      if (n !== 1) return;
      if (process.platform === "win32") process.exit(37);
      process.kill(process.pid, "SIGKILL");
    }});`,
      root,
      dest,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.ifError(child.error);
  if (process.platform === "win32") assert.equal(child.status, 37, child.stderr);
  else assert.equal(child.signal, "SIGKILL", child.stderr);
  const [stopped] = await readdir(dest);
  const partial = join(dest, stopped);
  const staged = [".pending.sqlite", "objects"];
  assert.deepEqual((await readdir(partial)).sort(), staged);
  assert.deepEqual(await readdir(join(partial, "objects")), [original[0].digest]);
  await assert.rejects(openLocalLibrary(partial, source), /Missing desktop catalog/);
  await assert.rejects(openLocalLibrary(partial), /unavailable/);

  const live = await openLocalLibrary(root);
  t.after(() => live.close());
  assert.deepEqual(live.list(), original);
  assert.ok(live.hasPendingCopy(job));
  assert.deepEqual(await live.read(1), png);
  assert.deepEqual(await live.read(2), other);
  const destination = join(dest, "retry");
  await mkdir(destination);
  const { directory, objects } = await live.snapshot(destination);
  assert.equal(objects, 2);
  const recovered = await openLocalLibrary(directory);
  t.after(() => recovered.close());
  assert.deepEqual(recovered.list(), original);
  assert.ok(recovered.hasPendingCopy(job));
  assert.deepEqual(await recovered.read(1), png);
  assert.deepEqual(await recovered.read(2), other);
  assert.deepEqual((await readdir(partial)).sort(), staged);
});
