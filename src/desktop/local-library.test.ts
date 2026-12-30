import { renameSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, mkdir, readdir, readFile, rename, writeFile, rm, unlink } from "node:fs/promises";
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

test("reopen managed originals with the input volume disconnected, then recover references", async (t) => {
  const { src, out, open } = await fixture(t);
  const source = await open();
  try {
    await source.ingest(["a.png"], "copy");
    await source.ingest(["b.png"], "reference");
  } finally {
    source.close();
  }
  const offline = src + "-offline";
  await rename(src, offline);
  const catalog = await open();
  try {
    assert.equal(catalog.list().length, 2);
    assert.deepEqual(await catalog.read(1), png);
    await assert.rejects(catalog.read(2), /unavailable|offline/i);
    await assert.rejects(catalog.ingest(["a.png"], "copy"), /unavailable|offline/i);
  } finally {
    catalog.close();
  }
  await rename(offline, src);
  const connected = await open();
  try {
    assert.deepEqual(await connected.read(2), png);
  } finally {
    connected.close();
  }
  await rename(out, out + "-offline");
  await assert.rejects(open(), /ENOENT/);
});

test("a source change after scanning cannot publish a stale reference batch", async (t) => {
  const { src, open } = await fixture(t);
  const db = await open();
  const newer = Buffer.concat([png, Buffer.from("new")]);
  try {
    await assert.rejects(
      db.ingest(["a.png", "b.png"], "reference", undefined, (n) => {
        if (n === 2) writeFileSync(join(src, "a.png"), newer);
      }),
      /changed/,
    );
    assert.deepEqual(db.list(), []);
    assert.equal(await db.ingest(["a.png", "b.png"], "reference"), 2);
    assert.deepEqual(await db.read(1), newer);
  } finally {
    db.close();
  }
});

test("a newer commit from a second writer cannot be eclipsed by a stale batch", async (t) => {
  const { src, out, open } = await fixture(t);
  const db = await open();
  const newer = Buffer.concat([png, Buffer.from("new")]);
  const entry = new URL("./local-library.ts", import.meta.url).href;
  try {
    await assert.rejects(
      db.ingest(["a.png", "b.png"], "copy", undefined, (n) => {
        if (n !== 2) return;
        writeFileSync(join(src, "a.png"), newer);
        const child = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            `
        import {openLocalLibrary} from ${JSON.stringify(entry)};
        const db=await openLocalLibrary(process.argv[1],process.argv[2]);
        await db.ingest(["a.png"],"copy");
        db.close();
      `,
            out,
            src,
          ],
          { encoding: "utf8", timeout: 15000 },
        );
        assert.equal(child.status, 0, child.stderr);
      }),
      /catalog changed/i,
    );
    assert.equal(db.list().length, 1);
    assert.deepEqual(await db.read(1), newer);
    assert.equal(await db.ingest(["a.png", "b.png"], "copy"), 1);
    assert.deepEqual(await db.read(2), png);
  } finally {
    db.close();
  }
});

test("reject invalid storage mode or dimensions instead of returning unrelated source bytes", async (t) => {
  const { out, open } = await fixture(t);
  const db = await open();
  const damage = new DatabaseSync(join(out, "catalog.sqlite"));
  try {
    await db.ingest(["a.png", "b.png"], "copy");
    damage.exec(
      "UPDATE history SET mode='unknown' WHERE revision=1; UPDATE history SET width=99 WHERE revision=2",
    );
    await assert.rejects(db.read(1), /catalog/i);
    await assert.rejects(db.read(2), /catalog/i);
  } finally {
    damage.close();
    db.close();
  }
});

test("refuse newer or unrelated SQLite catalogs before changing their schema or journal mode", async (t) => {
  const { out, open } = await fixture(t);
  const path = join(out, "catalog.sqlite");
  for (const sql of [
    "PRAGMA user_version=99",
    "CREATE TABLE unrelated(name TEXT)",
    "PRAGMA user_version=1; CREATE TABLE history(data TEXT)",
  ]) {
    const other = new DatabaseSync(path);
    other.exec(sql);
    other.close();
    const before = await readFile(path);
    await assert.rejects(open(), /catalog/i);
    assert.deepEqual(await readFile(path), before);
    await unlink(path);
  }
});

test("swapping source directories at the same path cannot silently redirect a live catalog", async (t) => {
  const { src, open } = await fixture(t);
  const db = await open();
  try {
    await db.ingest(["a.png"], "reference");
    await rename(src, src + "-saved");
    await mkdir(src);
    await writeFile(join(src, "a.png"), png);
    await assert.rejects(db.read(1), /source volume changed/i);
    await assert.rejects(db.ingest(["a.png"], "copy"), /source volume changed/i);
    assert.equal(db.list().length, 1);
  } finally {
    db.close();
  }
});

test("an unreadable catalog and an offline first open leave storage untouched", async (t) => {
  const { src, out, open } = await fixture(t);
  await rename(src, src + "-saved");
  await assert.rejects(open(), /volume unavailable/i);
  assert.deepEqual(await readdir(out), []);
  await rename(src + "-saved", src);
  const path = join(out, "catalog.sqlite");
  const corrupt = Buffer.from("Invalid catalog".repeat(80));
  await writeFile(path, corrupt);
  await assert.rejects(open(), /database|catalog/i);
  assert.deepEqual(await readFile(path), corrupt);
  assert.deepEqual(await readdir(out), ["catalog.sqlite"]);
});

test("a missing or zero-length catalog does not replace an existing collection with an empty one", async (t) => {
  const { out, open } = await fixture(t);
  const db = await open();
  try {
    await db.ingest(["a.png"], "copy");
  } finally {
    db.close();
  }
  const path = join(out, "catalog.sqlite");
  await rename(path, path + ".saved");
  await assert.rejects(open(), /missing desktop catalog/i);
  await assert.rejects(readFile(path), /ENOENT/);
  await writeFile(path, "");
  await assert.rejects(open(), /unrecognized desktop catalog/i);
  assert.equal((await readFile(path)).length, 0);
  await unlink(path);
  await rename(path + ".saved", path);
  const recovered = await open();
  try {
    assert.deepEqual(await recovered.read(1), png);
  } finally {
    recovered.close();
  }
});

test("a catalog stays tied to its source tree across restarts, including swaps at the same path", async (t) => {
  const { src, out, open } = await fixture(t);
  const db = await open();
  try {
    await db.ingest(["a.png"], "copy");
  } finally {
    db.close();
  }
  const different = src + "-different";
  await mkdir(different);
  await writeFile(join(different, "a.png"), png);
  await assert.rejects(openLocalLibrary(out, different), /different source/i);
  await rename(src, src + "-original");
  await rename(different, src);
  await assert.rejects(open(), /different source/i);
  const offline = await openLocalLibrary(out);
  try {
    assert.deepEqual(await offline.read(1), png);
  } finally {
    offline.close();
  }
  await rename(src, different);
  await rename(src + "-original", src);
  const connected = await open();
  try {
    assert.equal(await connected.ingest(["b.png"], "reference"), 1);
  } finally {
    connected.close();
  }
  assert.ok(!(await readFile(join(out, "catalog.sqlite"))).includes(Buffer.from(src)));
});

test("v1 migration verifies the entire current inventory before binding and preserves historical revisions", async (t) => {
  const { src, out, open } = await fixture(t);
  const db = await open();
  const newer = Buffer.concat([png, Buffer.from("updated")]);
  try {
    await db.ingest(["a.png"], "copy");
    await writeFile(join(src, "a.png"), newer);
    await db.ingest(["a.png"], "copy");
    await db.ingest(["b.png"], "reference");
  } finally {
    db.close();
  }
  const path = join(out, "catalog.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP TABLE source_binding; PRAGMA user_version=1;");
  legacy.close();
  const version = () => {
    const view = new DatabaseSync(path, { readOnly: true });
    try {
      return view.prepare("PRAGMA user_version").get()?.user_version;
    } finally {
      view.close();
    }
  };
  const offline = await openLocalLibrary(out);
  try {
    assert.deepEqual(await offline.read(1), png);
  } finally {
    offline.close();
  }
  assert.equal(version(), 1);
  await writeFile(join(src, "b.png"), newer);
  await assert.rejects(open(), /v1 source/i);
  assert.equal(version(), 1);
  await writeFile(join(src, "b.png"), png);
  const upgraded = await open();
  try {
    assert.equal(version(), 2);
    assert.deepEqual(await upgraded.read(1), png);
    assert.deepEqual(await upgraded.read(2), newer);
    assert.deepEqual(await upgraded.read(3), png);
    assert.equal(upgraded.list().length, 2);
  } finally {
    upgraded.close();
  }
});

test("a damaged binding cannot be silently replaced by the next importer", async (t) => {
  const { out, open } = await fixture(t);
  const db = await open();
  try {
    await db.ingest(["a.png"], "copy");
    const damaged = new DatabaseSync(join(out, "catalog.sqlite"));
    damaged.exec("DELETE FROM source_binding");
    damaged.close();
    await assert.rejects(db.ingest(["b.png"], "copy"), /source binding/i);
  } finally {
    db.close();
  }
  await assert.rejects(open(), /source binding/i);
});

for (const mode of ["copy", "reference"] as const) {
  test(
    mode + " aborts the whole batch when the source disappears at SQLite lock acquisition",
    async (t) => {
      const { src, open } = await fixture(t);
      const db = await open();
      const exec = DatabaseSync.prototype.exec;
      // Make the exact post-lock boundary deterministic without sleeps.
      let moved = false;
      try {
        DatabaseSync.prototype.exec = function (sql) {
          const result = exec.call(this, sql);
          if (sql === "BEGIN IMMEDIATE" && !moved) {
            renameSync(src, src + "-disconnected");
            moved = true;
          }
          return result;
        };
        await assert.rejects(db.ingest(["a.png", "b.png"], mode), /changed|ENOENT/);
        assert.equal(moved, true);
        assert.deepEqual(db.list(), []);
        await rename(src + "-disconnected", src);
        assert.equal(await db.ingest(["a.png", "b.png"], mode), 2);
        assert.deepEqual(await db.read(2), png);
      } finally {
        DatabaseSync.prototype.exec = exec;
        db.close();
      }
    },
  );
}

test("a vanished managed object blocks publication and a rescan repairs the missing bytes", async (t) => {
  const { out, open } = await fixture(t);
  const db = await open();
  try {
    await db.ingest(["a.png"], "copy");
    const path = join(out, "objects", String(db.list()[0].digest));
    await assert.rejects(
      db.ingest(["b.png"], "copy", undefined, () => renameSync(path, path + ".lost")),
      /stored object changed/i,
    );
    assert.equal(db.list().length, 1);
    assert.equal(await db.ingest(["a.png", "b.png"], "copy"), 1);
    assert.deepEqual(await db.read(1), png);
    assert.deepEqual(await db.read(2), png);
  } finally {
    db.close();
  }
});

test("a linked object directory cannot publish a queued copy even when every file still matches", async (t) => {
  const { out, open } = await fixture(t);
  const db = await open();
  const objects = join(out, "objects");
  const moved = join(out, "objects-moved");
  const exec = DatabaseSync.prototype.exec;
  let swapped = false;
  try {
    const id = await db.queueCopy(["a.png", "b.png"]);
    // A link back to the original files defeats checks on child metadata alone.
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql === "BEGIN IMMEDIATE" && !swapped) {
        renameSync(objects, moved);
        symlinkSync(moved, objects, "junction");
        swapped = true;
      }
      return result;
    };
    await assert.rejects(db.resumeCopy(id), /object directory changed/i);
    assert.equal(swapped, true);
    assert.deepEqual(db.list(), []);
    assert.equal(db.pendingCopies()[0].id, id);
    await unlink(objects);
    await rename(moved, objects);
    assert.equal(await db.resumeCopy(id), 2);
    assert.deepEqual(db.pendingCopies(), []);
    assert.deepEqual(await db.read(2), png);
  } finally {
    DatabaseSync.prototype.exec = exec;
    db.close();
  }
});

for (const change of ["reference", "source root"]) {
  test("v1 migration rolls back a " + change + " change at the write lock", async (t) => {
    const { src, out, open } = await fixture(t);
    const db = await open();
    try {
      await db.ingest(["a.png"], "copy");
      await db.ingest(["b.png"], "reference");
    } finally {
      db.close();
    }
    const catalog = join(out, "catalog.sqlite");
    const legacy = new DatabaseSync(catalog);
    legacy.exec("DROP TABLE source_binding; PRAGMA user_version=1;");
    legacy.close();
    const execute = DatabaseSync.prototype.exec;
    const moved = src + "-moved";
    const reference = join(src, "b.png");
    let injected = false;
    try {
      DatabaseSync.prototype.exec = function (sql) {
        const result = execute.call(this, sql);
        if (sql === "BEGIN IMMEDIATE" && !injected) {
          injected = true;
          if (change === "reference") writeFileSync(reference, Buffer.concat([png, png]));
          else {
            renameSync(src, moved);
            symlinkSync(moved, src, "junction");
          }
        }
        return result;
      };
      await assert.rejects(
        open().then((library) => library.close()),
        /source.*changed/i,
      );
      assert.ok(injected);
    } finally {
      DatabaseSync.prototype.exec = execute;
    }
    const view = new DatabaseSync(catalog, { readOnly: true });
    try {
      assert.equal(view.prepare("PRAGMA user_version").get()?.user_version, 1);
      assert.equal(
        view.prepare("SELECT 1 FROM sqlite_schema WHERE name='source_binding'").get(),
        undefined,
      );
    } finally {
      view.close();
    }
    const offline = await openLocalLibrary(out);
    try {
      assert.deepEqual(await offline.read(1), png);
      await assert.rejects(offline.read(2), /unavailable/i);
    } finally {
      offline.close();
    }
    if (change === "reference") await writeFile(reference, png);
    else {
      await unlink(src);
      await rename(moved, src);
    }
    const retried = await open();
    try {
      assert.deepEqual(await retried.read(2), png);
      assert.deepEqual(
        retried.list().map((row) => row.revision),
        [1, 2],
      );
    } finally {
      retried.close();
    }
  });
}
