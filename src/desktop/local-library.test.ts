import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, mkdir, readdir, writeFile, rm, unlink } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { openLocalLibrary } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
async function fixture(t: import("node:test").TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vitrine-native-"));
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 4 }));
  const src = join(dir, "source"),
    out = join(dir, "cabinet");
  await mkdir(src);
  await mkdir(out);
  await writeFile(join(src, "a.png"), png);
  await writeFile(join(src, "b.png"), png);
  const open = () => openLocalLibrary(out, src);
  return { src, out, open };
}

test("native copies deduplicate bytes and retain earlier versions after source deletion", async (t) => {
  const { out, src, open } = await fixture(t);
  const db = await open();
  try {
    assert.equal(await db.ingest(["a.png", "b.png"], "copy"), 2);
    assert.equal(await db.ingest(["a.png"], "copy"), 0);
    assert.equal((await readdir(join(out, "objects"))).length, 1);
    const changed = Buffer.concat([png, Buffer.from("extra")]);
    await writeFile(join(src, "a.png"), changed);
    assert.equal(await db.ingest(["a.png"], "copy"), 1);
    await unlink(join(src, "a.png"));
    assert.deepEqual(await db.read(1), png);
    assert.deepEqual(await db.read(3), changed);
    assert.equal(db.list().length, 2);
    await writeFile(join(out, "objects", String(db.list()[1].digest)), "bad");
    await assert.rejects(db.read(2), /damaged/);
    await assert.rejects(db.ingest(["b.png"], "copy"), /checksum/);
  } finally {
    db.close();
  }
});

test("in-place catalog detects offline and changed files, retains no copies", async (t) => {
  const { out, src, open } = await fixture(t);
  const db = await open();
  try {
    await db.ingest(["a.png", "b.png"], "reference");
    assert.deepEqual(await readdir(join(out, "objects")), []);
    await unlink(join(src, "a.png"));
    await writeFile(join(src, "b.png"), "changed");
    await assert.rejects(db.read(1), /ENOENT/);
    await assert.rejects(db.read(2), /damaged/);
    await assert.rejects(db.ingest(["../other"], "copy"), /relative/);
    assert.equal(db.list().length, 2);
  } finally {
    db.close();
  }
});

test("native cancellation and child process exit publish no partial batch and allow retry", async (t) => {
  const { out, src, open } = await fixture(t);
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
    await db.ingest(["a.png","b.png"],"copy",undefined,()=>process.exit(37));
  `,
      out,
      src,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(child.status, 37, child.stderr);
  const db = await open();
  try {
    assert.deepEqual(db.list(), []);
    const cancel = new AbortController();
    await assert.rejects(
      db.ingest(["a.png", "b.png"], "copy", cancel.signal, () => cancel.abort()),
      { name: "AbortError" },
    );
    assert.deepEqual(db.list(), []);
    assert.equal(await db.ingest(["a.png", "b.png"], "copy"), 2);
    assert.deepEqual(await db.read(2), png);
  } finally {
    db.close();
  }
});
