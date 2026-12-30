import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import fs, { mkdtemp, mkdir, writeFile, rm, rename, symlink, unlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openLocalLibrary, WatchQueueBusy } from "./local-library.ts";
import { watchFolder, type ScanResult } from "./watch-folder.ts";

async function fixture(t: TestContext, onReport?: () => void) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-watch-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const output = join(root, "out"),
    source = join(root, "input");
  await mkdir(source);
  await mkdir(output);
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const reports: ScanResult[] = [],
    errors: unknown[] = [];
  const open = () =>
    watchFolder(
      output,
      source,
      "copy",
      (r) => {
        reports.push(r);
        onReport?.();
      },
      (e) => errors.push(e),
    );
  return { output, source, bytes, reports, errors, open };
}

test("watched input reconciles a rename and missed changes across restart, retaining missing originals", async (t) => {
  const { output, source, bytes, reports, errors, open } = await fixture(t);
  const active = await open();
  try {
    await active.rescan();
    reports.length = 0;
    await writeFile(join(source, ".incoming"), bytes);
    await rename(join(source, ".incoming"), join(source, "a.png"));
    const deadline = Date.now() + 6000;
    while (!reports.some((r) => r.saved === 1) && Date.now() < deadline) await delay(50);
    assert.ok(
      reports.some((r) => r.saved === 1),
      "native file event was not reconciled",
    );
    await Promise.all([active.rescan(), active.rescan()]);
    assert.equal(
      reports.reduce((sum, r) => sum + r.saved, 0),
      1,
    );
  } finally {
    await active.close();
  }
  await unlink(join(source, "a.png"));
  await writeFile(join(source, "b.png"), bytes);
  await writeFile(join(source, "bad.png"), "broken");
  reports.length = 0;
  const next = await open();
  try {
    await next.rescan();
  } finally {
    await next.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(reports[0], { saved: 1, failed: ["bad.png"], missing: ["a.png"] });
  const db = await openLocalLibrary(output, source);
  try {
    assert.equal(db.list().length, 2);
    assert.deepEqual(await db.read(1), bytes);
  } finally {
    db.close();
  }
});

test("a rescan requested at handoff waits for its own report", { timeout: 10000 }, async (t) => {
  let ready!: () => void;
  const first = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const { source, bytes, reports, errors, open } = await fixture(t, ready);
  const watcher = await open();
  try {
    await first;
    // Stay in the report's microtask turn, before the previous scan's
    // cleanup. The new request must not resolve with the previous scan.
    writeFileSync(join(source, "a.png"), bytes);
    await watcher.rescan();
    assert.deepEqual(errors, []);
    assert.deepEqual(
      reports.slice(0, 2).map((r) => r.saved),
      [0, 1],
    );
  } finally {
    await watcher.close();
  }
});

test("all concurrent closes wait until the in-flight scan has stopped", async (t) => {
  const { reports, errors, open } = await fixture(t);
  const watcher = await open();
  let complete = false;
  const first = watcher.close().then(() => {
    complete = true;
  });
  await watcher.close();
  assert.ok(complete);
  await first;
  assert.equal(watcher.rescan(), undefined);
  assert.deepEqual(reports, []);
  assert.deepEqual(errors, []);
});

test("a nonrecursive watch reports only missing images inside its scope", async (t) => {
  const { source, output, bytes, open, reports, errors } = await fixture(t);
  await mkdir(join(source, "nested"));
  const names = ["nested/a.png", ".hidden.png", "panel.bin", "gone.PNG"];
  const db = await openLocalLibrary(output, source);
  try {
    for (const name of names) await writeFile(join(source, name), bytes);
    await db.ingest(names, "copy");
  } finally {
    db.close();
  }
  await unlink(join(source, "gone.PNG"));
  const active = await open();
  try {
    await active.rescan();
    assert.deepEqual(errors, []);
    assert.deepEqual(reports.at(-1), { saved: 0, missing: ["gone.PNG"], failed: [] });
  } finally {
    await active.close();
  }
});

test("a replacement folder at the same path must not report the original inventory missing", async (t) => {
  const { source, output, bytes, open, reports, errors } = await fixture(t);
  await writeFile(join(source, "original.png"), bytes);
  const active = await open();
  try {
    await active.rescan();
    reports.length = 0;
    await rename(source, source + "-offline");
    await mkdir(source);
    await active.rescan();
    assert.deepEqual(reports, []);
    assert.ok(errors.some((error) => /source.*changed/i.test(String(error))));
  } finally {
    await active.close();
  }
  const offline = await openLocalLibrary(output);
  try {
    assert.equal(offline.list().length, 1);
    assert.deepEqual(await offline.read(1), bytes);
  } finally {
    offline.close();
  }
});

test("a catalog write error stops the scan without mislabelling images and restart retries", async (t) => {
  const { source, output, bytes, open, reports, errors } = await fixture(t);
  for (const name of ["a.png", "b.png"]) await writeFile(join(source, name), bytes);
  const init = await openLocalLibrary(output, source);
  init.close();
  const sql = new DatabaseSync(join(output, "catalog.sqlite"));
  try {
    // Force SQLite itself to reject publication, independently of the image reader.
    sql.exec(
      "CREATE TRIGGER refuse BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'catalog unavailable'); END",
    );
    const watcher = await open();
    try {
      await watcher.rescan();
      assert.deepEqual(reports, []);
      assert.ok(errors.some((error) => String(error).includes("catalog unavailable")));
      assert.equal(sql.prepare("SELECT count(*) AS n FROM history").get()?.n, 0);
    } finally {
      await watcher.close();
    }
    sql.exec("DROP TRIGGER refuse");
  } finally {
    sql.close();
  }
  errors.length = 0;
  const retry = await open();
  try {
    await retry.rescan();
    assert.deepEqual(errors, []);
    assert.deepEqual(reports[0], { saved: 2, missing: [], failed: [] });
  } finally {
    await retry.close();
  }
});

test("a junction to the moved source must not count as a reconnected watch", async (t) => {
  const { source, bytes, open, reports, errors } = await fixture(t);
  const moved = source + "-moved";
  await writeFile(join(source, "original.png"), bytes);
  const active = await open();
  try {
    await active.rescan();
    reports.length = 0;
    await rename(source, moved);
    await symlink(moved, source, "junction");
    await unlink(join(moved, "original.png"));
    await active.rescan();
    assert.deepEqual(reports, []);
    assert.ok(errors.some((error) => /source.*changed/i.test(String(error))));
    await unlink(source);
    await rename(moved, source);
    await writeFile(join(source, "original.png"), bytes);
    await active.rescan();
    assert.deepEqual(reports.at(-1), { saved: 0, failed: [], missing: [] });
  } finally {
    await active.close();
  }
});

test("rejected watch notifications leave published scans intact and synchronous faults observable", async (t) => {
  const { output, source, bytes, reports, errors } = await fixture(t);
  await writeFile(join(source, "page.png"), bytes);
  const fault = Error("Report failed synchronously");
  const watcher = await watchFolder(
    output,
    source,
    "copy",
    (report) => {
      reports.push(report);
      if (reports.length === 1) throw fault;
      return Promise.reject(Error("Report view disconnected"));
    },
    async (error) => {
      errors.push(error);
      throw Error("Error view disconnected");
    },
  );
  try {
    await watcher.rescan();
    await watcher.rescan();
    await delay(0);
    assert.deepEqual(errors, [fault]);
    assert.deepEqual(reports.slice(0, 2).map((r) => r.saved), [1, 0]);
  } finally {
    await watcher.close();
  }
  const offline = await openLocalLibrary(output);
  try {
    assert.equal(offline.list().length, 1);
    assert.deepEqual(await offline.read(1), bytes);
  } finally {
    offline.close();
  }
});

test("an interrupted watch reports the disconnected volume without leaking its path", async (t) => {
  const { source, bytes, open, reports, errors } = await fixture(t);
  await writeFile(join(source, "a.png"), bytes);
  const watcher = await open();
  try {
    await watcher.rescan();
    reports.length = 0;
    await rename(source, source + "-away");
    await watcher.rescan();
    assert.equal(reports.length, 0);
    assert.ok(errors.length);
    for (const error of errors) {
      assert.ok(error instanceof Error && !("path" in error));
      assert.ok(!error.message.includes(source));
      assert.match(error.message, /source.*unavailable/i);
    }
    await rename(source + "-away", source);
    await writeFile(join(source, "絵.png"), bytes);
    await watcher.rescan();
    assert.equal(reports.reduce((count, report) => count + report.saved, 0), 1);
    assert.ok(reports.every((report) => !report.failed.length && !report.missing.length));
  } finally {
    await watcher.close();
  }
});

test("a reference watcher cannot repeatedly demote an unchanged managed image", async (t) => {
  const { output, source, bytes, reports, errors, open } = await fixture(t);
  await writeFile(join(source, "page.png"), bytes);
  const copy = await open();
  try {
    await copy.rescan();
    const reference = await watchFolder(
      output,
      source,
      "reference",
      (report) => reports.push(report),
      (error) => errors.push(error),
    );
    try {
      await reference.rescan();
      await copy.rescan();
      await reference.rescan();
      assert.deepEqual(errors, []);
      assert.equal(reports.reduce((n, report) => n + report.saved, 0), 1);
    } finally {
      await reference.close();
    }
  } finally {
    await copy.close();
  }
  await rename(source, source + "-away");
  const offline = await openLocalLibrary(output);
  try {
    assert.equal(offline.list()[0].revision, 1);
    assert.deepEqual(await offline.read(1), bytes);
  } finally {
    offline.close();
  }
  // A deliberate import can still choose reference mode.
  await rename(source + "-away", source);
  const manual = await openLocalLibrary(output, source);
  try {
    assert.equal(await manual.ingest(["page.png"], "reference"), 1);
    assert.equal(manual.list()[0].mode, "reference");
  } finally {
    manual.close();
  }
});

// Change the actual directory immediately after the host records its identity.
// The same leaf name in each tree makes any unintended retarget visible.
for (const alias of [true, false]) {
  test("watch approval survives a switched " + (alias ? "junction" : "directory"), async (t) => {
    const { output, source, bytes, errors, reports } = await fixture(t);
    const selected = alias ? source + "-link" : source;
    const other = source + "-replacement";
    await mkdir(other);
    await writeFile(join(source, "page.png"), bytes);
    await writeFile(join(other, "page.png"), Buffer.concat([bytes, Buffer.from("replacement")]));
    if (alias) await symlink(source, selected, "junction");
    const stat = fs.stat;
    let switched = false;
    const hook = t.mock.method(fs, "stat", async (...args: unknown[]) => {
      const result = await Reflect.apply(stat, fs, args);
      if (!switched) {
        switched = true;
        if (alias) {
          await unlink(selected);
          await symlink(other, selected, "junction");
        } else {
          await rename(source, source + "-away");
          await rename(other, source);
        }
      }
      return result;
    });
    syncBuiltinESMExports();
    let active;
    try {
      const opening = watchFolder(
        output,
        selected,
        "copy",
        (report) => reports.push(report),
        (error) => errors.push(error),
      );
      if (!alias) {
        await assert.rejects(
          opening.then(async (watcher) => watcher.close()),
          /source.*changed/i,
        );
        assert.ok(switched);
        assert.deepEqual(await fs.readdir(output), []);
        return;
      }
      active = await opening;
      await active.rescan();
      assert.ok(switched);
      assert.ok(errors.some((error) => /source.*changed/i.test(String(error))));
      assert.equal(reports.length, 0);
      await unlink(selected);
      await symlink(source, selected, "junction");
      await active.rescan();
      assert.equal(
        reports.reduce((n, r) => n + r.saved, 0),
        1,
      );
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
      await active?.close();
    }
    const offline = await openLocalLibrary(output);
    try {
      assert.deepEqual(await offline.read(1), bytes);
    } finally {
      offline.close();
    }
  });
}

test("rechecking unchanged pages needs no SQLite writer and still detects damaged objects", async (t) => {
  const { source, output, bytes } = await fixture(t);
  await mkdir(join(source, "chapter"));
  const name = "chapter/one.png";
  await writeFile(join(source, name), bytes);
  const writer = await openLocalLibrary(output, source);
  t.after(() => writer.close());
  await writer.ingest([name], "copy");
  const watch = await openLocalLibrary(output, source, "resume");
  t.after(() => watch.close());
  const signal = new AbortController().signal;
  const gate = new DatabaseSync(join(output, "catalog.sqlite"));
  const original = writer.list();
  const object = join(output, "objects", String(original[0].digest));
  try {
    gate.exec("BEGIN IMMEDIATE");
    assert.equal(await watch.reconcileImage(name, "copy", signal), 0);
    assert.equal(await watch.reconcileImage(name, "reference", signal), 0);
    await writeFile(object, Buffer.concat([bytes, Buffer.from("changed")]));
    await assert.rejects(watch.reconcileImage(name, "copy", signal), /checksum mismatch/i);
    assert.deepEqual(watch.list(), original);
  } finally {
    gate.close();
  }
  await writeFile(object, bytes);
  await writeFile(join(source, name), Buffer.concat([bytes, Buffer.from("new")]));
  assert.equal(await watch.reconcileImage(name, "copy", signal), 1);
  assert.deepEqual(await watch.read(1), bytes);
});

test("a reference scan repairs a missing unchanged copy but preserves a damaged object", async (t) => {
  const { output, source, bytes, errors, reports } = await fixture(t);
  const file = join(source, "page.png");
  await writeFile(file, bytes);
  const catalog = await openLocalLibrary(output, source);
  t.after(() => catalog.close());
  await catalog.ingest(["page.png"], "copy");
  const original = catalog.list();
  const object = join(output, "objects", String(original[0].digest));
  await unlink(object);
  const watcher = await watchFolder(
    output,
    source,
    "reference",
    (report) => reports.push(report),
    (error) => errors.push(error),
  );
  try {
    await watcher.rescan();
    assert.deepEqual(reports.at(-1), { saved: 0, missing: [], failed: [] });
    assert.deepEqual(catalog.list(), original);
    assert.deepEqual(await catalog.read(1), bytes);

    const damaged = Buffer.from(bytes);
    damaged[damaged.length - 1] ^= 1;
    await writeFile(object, damaged);
    await watcher.rescan();
    assert.deepEqual(reports.at(-1), { saved: 0, missing: [], failed: ["page.png"] });
    assert.deepEqual(await fs.readFile(object), damaged);
    assert.deepEqual(catalog.list(), original);

    await unlink(object);
    await watcher.rescan();
    assert.deepEqual(reports.at(-1), { saved: 0, missing: [], failed: [] });
    assert.deepEqual(errors, []);
  } finally {
    await watcher.close();
  }
  // Different bytes are a new reference. They cannot replace the old copy.
  const changed = Buffer.concat([bytes, Buffer.from("new")]);
  await writeFile(file, changed);
  assert.equal(
    await catalog.reconcileImage("page.png", "reference", new AbortController().signal),
    1,
  );
  assert.equal(catalog.list()[0].mode, "reference");
  assert.deepEqual(await catalog.read(2), changed);
  await rename(source, source + "-away");
  const offline = await openLocalLibrary(output);
  try {
    assert.equal(offline.list()[0].revision, 2);
    assert.deepEqual(await offline.read(1), bytes);
  } finally {
    offline.close();
  }
});

test("a queued copy during final folder validation replaces the scan report", async (t) => {
  const { source, output, bytes, reports, errors } = await fixture(t);
  const chapter = join(source, "Chapter");
  await mkdir(chapter);
  await writeFile(join(chapter, "1.png"), bytes);
  const peer = await openLocalLibrary(output, source);
  const folder = await fs.realpath(chapter);
  const lstat = fs.lstat;
  let job: string | undefined;
  let armed = true;
  // The final check revisits this folder after its reference is committed.
  const hook = t.mock.method(fs, "lstat", async (...args: unknown[]) => {
    const result = await Reflect.apply(lstat, fs, args);
    if (armed && args[0] === folder && peer.list().length) {
      armed = false;
      job = await peer.queueCopy(["Chapter/1.png"]);
    }
    return result;
  });
  syncBuiltinESMExports();
  let watcher;
  try {
    watcher = await watchFolder(
      output,
      source,
      "reference",
      (row) => reports.push(row),
      (error) => errors.push(error),
      { existingOnly: true, tree: true },
    );
    await watcher.rescan();
    assert.ok(job);
    assert.deepEqual(reports, []);
    assert.ok(errors[0] instanceof WatchQueueBusy);
    assert.equal(errors[0].pendingJobs, 1);
    assert.equal(errors[0].pendingPages, 1);
    await watcher.close();
    assert.equal(peer.list()[0].mode, "reference");
    assert.equal(await peer.resumeCopy(job), 1);
    assert.equal(peer.list()[0].mode, "copy");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    await watcher?.close();
    peer.close();
  }
});

test("tree monitoring ignores hidden and linked folders, reconnects a replacement and keeps missing originals", async (t) => {
  const { output, source, bytes, reports, errors } = await fixture(t);
  const outside = output + "-private",
    hidden = join(source, ".hidden");
  const nested = join(source, "Volume Δ");
  for (const folder of [outside, hidden, nested]) {
    await mkdir(folder);
    await writeFile(join(folder, "1.png"), bytes);
  }
  await symlink(outside, join(source, "link"), "junction");
  const watch = await watchFolder(
    output,
    source,
    "copy",
    (result) => reports.push(result),
    (error) => errors.push(error),
    { tree: true },
  );
  try {
    await watch.rescan();
    assert.deepEqual(reports[0], { saved: 1, failed: [], missing: [] });
    await rename(nested, output + "-saved");
    await symlink(outside, nested, "junction");
    await watch.rescan();
    assert.deepEqual(reports.at(-1)?.missing, ["Volume Δ/1.png"]);
    await unlink(nested);
    await mkdir(nested);
    await watch.rescan();
    await writeFile(join(outside, "new"), bytes);
    await rename(join(outside, "new"), join(nested, "2.png"));
    const deadline = Date.now() + 6000;
    while (reports.reduce((n, r) => n + r.saved, 0) < 2 && Date.now() < deadline) await delay(50);
    assert.deepEqual(errors, []);
    assert.equal(
      reports.reduce((n, r) => n + r.saved, 0),
      2,
    );
  } finally {
    await watch.close();
  }
  const db = await openLocalLibrary(output);
  try {
    assert.deepEqual(
      db.list().map((row) => row.name),
      ["Volume Δ/1.png", "Volume Δ/2.png"],
    );
    assert.deepEqual(await db.read(1), bytes);
  } finally {
    db.close();
  }
});
