import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { fixturePng } from "./fixture-png.mjs";

const command = fileURLToPath(new URL("native-import.mjs", import.meta.url));
// Only the disposable CLI child and its worker load this hook. Keep the
// actual SQLite transactions, worker, source and object writes.
const hook = `
import { renameSync } from "node:fs";
import { Worker, isMainThread } from "node:worker_threads";
import { DatabaseSync, StatementSync } from "node:sqlite";
const { catalog, replacement, phase } = process.env;
let moved = false;
function swap() {
  if (moved) return;
  moved = true;
  renameSync(catalog, catalog + "-held");
  renameSync(replacement, catalog);
}
if (isMainThread && phase === "exit") {
  const emit = Worker.prototype.emit;
  Worker.prototype.emit = function (event, ...args) {
    if (event === "exit") swap();
    return emit.call(this, event, ...args);
  };
}
if (!isMainThread) {
  if (phase === "startup") swap();
  if (phase === "binding") {
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql, ...args) {
      if (sql.includes("FROM source_binding")) swap();
      return prepare.call(this, sql, ...args);
    };
  }
  if (phase === "snapshot") {
    const iterate = StatementSync.prototype.iterate;
    StatementSync.prototype.iterate = function (...args) {
      const rows = iterate.apply(this, args);
      if (!this.sourceSQL.includes("GROUP BY q.id")) return rows;
      return (function* () { yield* rows; swap(); })();
    };
  }
}`;

for (const phase of ["startup", "binding", "snapshot", "exit"]) {
  // Windows can deny moving the directory while SQLite holds the file.
  const skip = process.platform === "win32" && ["binding", "snapshot"].includes(phase);
  test("resume refuses a substituted catalog at worker " + phase, { skip }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vitrine-resume-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const input = join(root, "private-input");
    const catalog = join(root, "private-original");
    const replacement = join(root, "private-other");
    for (const dir of [input, catalog, replacement]) await mkdir(dir);
    await writeFile(join(input, "a.png"), fixturePng(1));
    await writeFile(join(input, "b.png"), fixturePng(2));
    // Both catalogs have the same source binding. An unrelated empty queue
    // must never turn a pending result into a successful completion.
    async function seed(dir, name) {
      const db = await openLocalLibrary(dir, input);
      try {
        return name ? [await db.queueCopy([name])] : [];
      } finally {
        db.close();
      }
    }
    const first = await seed(catalog, "a.png");
    const other = await seed(replacement, ["startup", "binding"].includes(phase) ? "b.png" : null);
    if (phase === "exit") await rm(join(input, "a.png"));
    const preload = "data:text/javascript," + encodeURIComponent(hook);
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", preload, command, "resume", input, catalog],
      {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, NODE_NO_WARNINGS: "1", catalog, replacement, phase },
      },
    );
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /private-|\.sqlite|\.png/i);
    assert.ok((await readdir(root)).includes("private-original-held"), "swap did not execute");
    for (const [dir, jobs] of [
      [catalog + "-held", first],
      [catalog, other],
    ]) {
      const db = await openLocalLibrary(dir);
      try {
        assert.deepEqual(
          db.pendingCopies().map((job) => job.id),
          jobs,
        );
        assert.deepEqual(db.list(), []);
        assert.deepEqual(await readdir(join(dir, "objects")), []);
      } finally {
        db.close();
      }
    }
    assert.equal(child.status, 1, child.stdout);
    assert.doesNotMatch(child.stdout, /"state":"saved"|"pendingJobs":0/);
  });
}
