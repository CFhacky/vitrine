import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { runQueuedCopies } from "./copy-worker.ts";
import { openLocalLibrary } from "./local-library.ts";

const [original, replacement] = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
].map((data) => Buffer.from(data, "base64"));

test("process loss on either side of COMMIT recovers the whole copy request exactly once", (t) =>
  checkCommitBoundary(t, "live"));

test("a copy resumed directly from a standalone snapshot survives process loss offline", (t) =>
  checkCommitBoundary(t, "restored"));

test("queue admission on a restored catalog survives process loss offline", (t) =>
  checkCommitBoundary(t, "admission"));

async function checkCommitBoundary(t: TestContext, action: "live" | "restored" | "admission") {
  const admission = action === "admission";
  const root = await mkdtemp(join(tmpdir(), "vitrine-commit-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  let directory = join(root, "catalog");
  const source = join(root, "input");
  await mkdir(directory);
  await mkdir(source);
  const names = Array.from({ length: 64 }, (_, i) => "page-" + i + ".png");
  const writer = await openLocalLibrary(directory, source);
  let job: string;
  try {
    await writeFile(join(source, names[0]), original);
    await writer.ingest([names[0]], "copy");
    for (const name of names) await writeFile(join(source, name), replacement);
    job = admission ? "" : await writer.queueCopy(names);
    if (action !== "live") {
      const target = join(root, "snapshots");
      await mkdir(target);
      directory = (await writer.snapshot(target)).directory;
    }
  } finally {
    // The child must be the only process holding an open catalog.
    writer.close();
  }

  const file = join(directory, "catalog.sqlite");
  if (action === "restored") {
    // Cancellation can leave reusable objects. It must not convert the
    // standalone database before the first publication attempt.
    const before = await readFile(file);
    const paused = await openLocalLibrary(directory, source, "resume");
    try {
      const stop = new AbortController();
      await assert.rejects(
        paused.resumeCopy(job, stop.signal, () => stop.abort()),
        { name: "AbortError" },
      );
      assert.ok(paused.hasPendingCopy(job));
    } finally {
      paused.close();
    }
    assert.deepEqual(await readFile(file), before);
  }
  for (const phase of ["before", "after"]) {
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import { statSync, writeSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      import { openLocalLibrary } from ${JSON.stringify(new URL("./local-library.ts", import.meta.url).href)};
      const [directory, source, file, job, phase, count] = process.argv.slice(1);
      const db = await openLocalLibrary(directory, source, "resume");
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        // Force dirty pages into SQLite's WAL before the commit record.
        if (sql === "BEGIN IMMEDIATE") exec.call(this, "PRAGMA cache_size=2; PRAGMA cache_spill=1");
        if (sql !== "COMMIT") return exec.call(this, sql);
        assert.ok(this.isTransaction);
        assert.equal(db.pendingCopies().length, job ? 0 : 1);
        assert.equal(db.list().length, job ? Number(count) : 1);
        if (phase === "after") exec.call(this, sql);
        assert.equal(this.isTransaction, phase === "before");
        const bytes = statSync(file + "-wal").size;
        assert.ok(bytes > 32);
        writeSync(1, String(bytes));
        if (process.platform === "win32") process.exit(37);
        process.kill(process.pid, "SIGKILL");
      };
      if (job) await db.resumeCopy(job);
      else await db.queueCopy(Array.from({ length: Number(count) }, (_, i) => "page-" + i + ".png"));
      throw Error("Did not reach the commit boundary.");
      `,
        directory,
        source,
        file,
        job,
        phase,
        String(names.length),
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.ifError(child.error);
    if (process.platform === "win32") assert.equal(child.status, 37, child.stderr);
    else assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.ok(Number(child.stdout) > 32);
    t.diagnostic(phase + " COMMIT, WAL bytes " + child.stdout);

    await rename(source, source + "-offline");
    const offline = await openLocalLibrary(directory);
    try {
      const before = phase === "before";
      assert.equal(offline.list().length, before || admission ? 1 : names.length);
      if (admission) {
        assert.deepEqual(
          offline.pendingCopies().map(({ pages }) => pages),
          before ? [] : [names.length],
        );
        assert.deepEqual(await offline.read(1), original);
        continue;
      }
      assert.deepEqual(
        offline.pendingCopies().map(({ id, pages }) => [id, pages]),
        before ? [[job, names.length]] : [],
      );
      assert.deepEqual(await offline.read(1), original);
      const inventory = await offline.verifyCopies();
      assert.equal(inventory.verified, before ? 1 : 2);
      assert.equal(inventory.queued, before ? 1 : 0);
      if (!before)
        for (const row of offline.list())
          assert.deepEqual(await offline.read(Number(row.revision)), replacement);
    } finally {
      offline.close();
      await rename(source + "-offline", source);
    }
  }
  if (admission) {
    const saved = await runQueuedCopies({ directory, source });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].state, "saved");
    assert.equal(saved[0].pages, names.length);
  }
  // The committed worker died before notifying its host. Restart cannot
  // republish the request or generate a second save notification.
  const events: unknown[] = [];
  assert.deepEqual(
    await runQueuedCopies({ directory, source }, undefined, (event) => {
      events.push(event);
    }),
    [],
  );
  assert.deepEqual(events, []);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("SELECT count(*) AS n FROM history").get()?.n, names.length + 1);
  } finally {
    db.close();
  }
}
