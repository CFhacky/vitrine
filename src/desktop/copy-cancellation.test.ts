import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runQueuedCopies } from "./copy-worker.ts";
import { openLocalLibrary } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-copy-stop-"));
  const task = { source: join(root, "input"), directory: join(root, "catalog") };
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await mkdir(task.source);
  await mkdir(task.directory);
  await writeFile(join(task.source, "page.png"), png);
  const db = await openLocalLibrary(task.directory, task.source);
  const id = await db.queueCopy(["page.png"]);
  return { task, db, id };
}

test("abort at publication lock acquisition rolls back the pending request", async (t) => {
  const { db, id } = await setup(t);
  const controller = new AbortController();
  const exec = DatabaseSync.prototype.exec;
  try {
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql === "BEGIN IMMEDIATE") controller.abort();
      return result;
    };
    await assert.rejects(db.resumeCopy(id, controller.signal), { name: "AbortError" });
    assert.ok(db.hasPendingCopy(id));
    assert.deepEqual(db.list(), []);
    assert.equal(await db.resumeCopy(id), 1);
    assert.deepEqual(await db.read(1), png);
  } finally {
    DatabaseSync.prototype.exec = exec;
    db.close();
  }
});

test("host abort while waiting for a competing writer leaves a staged copy pending", async (t) => {
  const { task, db, id } = await setup(t);
  const blocker = new DatabaseSync(join(task.directory, "catalog.sqlite"));
  const controller = new AbortController();
  try {
    blocker.exec("BEGIN IMMEDIATE");
    let staged!: () => void;
    const prepared = new Promise<void>((resolve) => {
      staged = resolve;
    });
    const states: string[] = [];
    const run = runQueuedCopies(task, controller.signal, ({ state }) => {
      states.push(state);
      if (state === "preparing") staged();
    });
    try {
      // The worker has staged its only page. Let it enter the synchronous
      // SQLite wait, then send the real host stop before releasing the lock.
      await Promise.race([prepared, run]);
      await wait(100);
      controller.abort();
    } finally {
      blocker.exec("ROLLBACK");
    }
    await assert.rejects(run, { name: "AbortError" });
    assert.deepEqual(states, ["preparing", "pending"]);
    t.diagnostic(JSON.stringify({ pending: db.hasPendingCopy(id), published: db.list().length }));
    assert.deepEqual(db.list(), []);
    assert.ok(db.hasPendingCopy(id));
    assert.deepEqual(await runQueuedCopies(task), [{ id, state: "saved", pages: 1 }]);
    assert.deepEqual(await db.read(1), png);
  } finally {
    blocker.close();
    db.close();
  }
});

test("a stop observed before commit rolls back both the revision and queue removal", async (t) => {
  const { db, id } = await setup(t);
  const controller = new AbortController();
  let sawWrite = false;
  try {
    await assert.rejects(
      db.resumeCopy(id, controller.signal, undefined, () => {
        if (!db.hasPendingCopy(id)) {
          sawWrite = db.list().length === 1;
          controller.abort();
        }
      }),
      { name: "AbortError" },
    );
    assert.ok(sawWrite);
    assert.deepEqual(db.list(), []);
    assert.ok(db.hasPendingCopy(id));
    assert.equal(await db.resumeCopy(id), 1);
    assert.deepEqual(await db.read(1), png);
  } finally {
    db.close();
  }
});

for (const abort of [false, true]) {
  test(
    (abort ? "cancel during remount" : "remount at publication") +
      " pauses one job and replays both once",
    async (t) => {
      const { db, task, id } = await setup(t);
      const blocker = new DatabaseSync(join(task.directory, "catalog.sqlite"));
      const moved = task.source + "-away";
      const statuses: unknown[] = [];
      try {
        await writeFile(join(task.source, "second.png"), png);
        const second = await db.queueCopy(["second.png"]);
        blocker.exec("BEGIN IMMEDIATE");
        let staged!: () => void;
        const prepared = new Promise<void>((resolve) => {
          staged = resolve;
        });
        const controller = new AbortController();
        const run = runQueuedCopies(task, controller.signal, (event) => {
          statuses.push(event);
          if (event.state === "preparing") staged();
        });
        try {
          await Promise.race([prepared, run]);
          await rename(task.source, moved);
          await mkdir(task.source);
          if (abort) controller.abort();
        } finally {
          blocker.exec("ROLLBACK");
        }
        if (abort) await assert.rejects(run, { name: "AbortError" });
        else
          assert.deepEqual(await run, [{ id, state: "pending", pages: 0, blockedBy: "storage" }]);
        assert.deepEqual(statuses, [
          { job: 1, jobs: 2, state: "preparing", pages: 1, total: 1 },
          {
            job: 1,
            jobs: 2,
            state: "pending",
            pages: 0,
            total: 1,
            ...(abort ? {} : { blockedBy: "storage" }),
          },
        ]);
        assert.deepEqual(db.list(), []);
        assert.deepEqual(
          db.pendingCopies().map((row) => row.id),
          [id, second],
        );
        await rm(task.source, { recursive: true });
        await rename(moved, task.source);
        let saves = 0;
        const resume = () =>
          runQueuedCopies(task, undefined, ({ state }) => {
            if (state === "saved") saves++;
          });
        await Promise.all([resume(), resume()]);
        assert.equal(saves, 2);
        assert.equal(blocker.prepare("SELECT count(*) AS n FROM history").get()?.n, 2);
        assert.deepEqual(db.pendingCopies(), []);
      } finally {
        blocker.close();
        db.close();
      }
    },
  );
}
