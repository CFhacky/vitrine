import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runQueuedCopies } from "../src/desktop/copy-worker.ts";
import { checkCatalogPin, openLocalLibrary, pinCatalog } from "../src/desktop/local-library.ts";
import { transferNotice } from "./transfer-notice.mjs";

const after = Object.freeze({
  state: "checked",
  managedIntact: true,
  verified: 2,
  missing: 0,
  mismatched: 0,
  unreadable: 0,
  pending: 0,
  pendingJobs: 0,
  pendingPages: 0,
  references: 0,
});
const before = Object.freeze({
  ...after,
  verified: 0,
  pending: 2,
  pendingJobs: 1,
  pendingPages: 2,
});
const finished = Object.freeze({
  state: "finished",
  saved: 2,
  pending: 0,
  pendingJobs: 0,
  pendingPages: 0,
});

test("only a full verified drain reports completion, including shared image bytes", () => {
  assert.equal(transferNotice(before, finished, after), "complete");
  assert.equal(
    transferNotice({ ...before, references: 2, pendingJobs: 2 }, finished, {
      ...after,
      verified: 1,
    }),
    "complete",
  );
  assert.equal(transferNotice({ ...before, verified: 2 }, finished, after), "complete");
  const empty = { ...finished, saved: 0 };
  assert.equal(transferNotice(after, empty, after), "unchanged");
  // Stale or disappeared work cannot be attributed to this invocation.
  assert.equal(transferNotice(after, finished, after), "incomplete");
  assert.equal(transferNotice(before, empty, after), "incomplete");
});

test("interruption, pending work and damaged or inconsistent inventories stay incomplete", () => {
  for (const row of [
    null,
    { state: "preparing", pages: 2 },
    { state: "removed", pages: 0 },
    { ...finished, saved: 1 },
    { ...finished, saved: 3 },
    { ...finished, pending: 1 },
    { ...finished, pendingJobs: 1 },
    { ...finished, pendingPages: 1 },
  ])
    assert.equal(transferNotice(before, row, after), "incomplete");
  for (const bad of [
    { managedIntact: false },
    { missing: 1 },
    { mismatched: 1 },
    { unreadable: 1 },
    { state: "pending" },
  ]) {
    assert.equal(transferNotice({ ...before, ...bad }, finished, after), "incomplete");
    assert.equal(transferNotice(before, finished, { ...after, ...bad }), "incomplete");
  }
  for (const bad of [
    { verified: 0 },
    { verified: 3 },
    { references: 1 },
    { pending: 1, pendingJobs: 1, pendingPages: 1 },
  ])
    assert.equal(transferNotice(before, finished, { ...after, ...bad }), "incomplete");
  for (const bad of [
    { verified: 3 },
    { references: 3 },
    { pendingJobs: 0 },
    { pendingJobs: 3 },
    { pending: 1 },
  ])
    assert.equal(transferNotice({ ...before, ...bad }, finished, after), "incomplete");
});

test("missing summaries and unsafe counts never produce a success notice", () => {
  for (const bad of [null, undefined, {}, []]) {
    assert.equal(transferNotice(bad, finished, after), "incomplete");
    assert.equal(transferNotice(before, finished, bad), "incomplete");
  }
  for (const value of [
    undefined,
    null,
    -1,
    0.5,
    "2",
    true,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(
      transferNotice(
        { ...before, pendingPages: value, pending: value },
        { ...finished, saved: value },
        after,
      ),
      "incomplete",
    );
    assert.equal(transferNotice(before, finished, { ...after, verified: value }), "incomplete");
  }
});

const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);

test("host summaries require every named job exactly once, in the original order", () => {
  const ids = ["first", "second"];
  const jobs = ids.map((id) => ({ id, state: "saved", pages: 1 }));
  const initial = { ...before, pendingJobs: 2, ids };
  const result = { ...finished, jobs };
  const checked = { ...after, ids: [] };
  assert.equal(transferNotice(initial, result, checked), "complete");
  assert.equal(transferNotice(checked, { ...finished, saved: 0, jobs: [] }, checked), "unchanged");
  assert.equal(transferNotice(initial, finished, checked), "incomplete");
  assert.equal(transferNotice(before, result, after), "incomplete");
  assert.equal(transferNotice(initial, result, { ...after, ids: ["stale"] }), "incomplete");
  for (const bad of [
    jobs.slice().reverse(),
    jobs.slice(1),
    [jobs[0], jobs[0]],
    [jobs[0], { ...jobs[1], state: "removed" }],
    [jobs[0], { ...jobs[1], pages: 0 }],
    [jobs[0], { ...jobs[1], pages: 2 }],
  ])
    assert.equal(transferNotice(initial, { ...finished, jobs: bad }, checked), "incomplete");
  for (const id of ["", null, "first"]) {
    const repeated = { ...initial, ids: ["first", id] };
    const rows = [jobs[0], { ...jobs[1], id }];
    assert.equal(transferNotice(repeated, { ...finished, jobs: rows }, checked), "incomplete");
  }
});

test("replacing a queued job with the same source and page count cannot acknowledge the old request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-notice-job-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const source = join(root, "source"),
    directory = join(root, "catalog");
  await mkdir(source);
  await mkdir(directory);
  const pages = ["one.png", "two.png"];
  for (const name of pages) await writeFile(join(source, name), bytes);
  const db = await openLocalLibrary(directory, source);
  let original, replacement;
  try {
    original = await db.queueCopy(pages);
    assert.equal(db.cancelCopy(original), pages.length);
    replacement = await db.queueCopy(pages);
    assert.notEqual(original, replacement);
  } finally {
    db.close();
  }
  const jobs = await runQueuedCopies({ directory, source });
  const result = { ...finished, jobs };
  const checked = { ...after, verified: 1, ids: [] };
  assert.equal(transferNotice({ ...before, ids: [original] }, result, checked), "incomplete");
  assert.equal(transferNotice({ ...before, ids: [replacement] }, result, checked), "complete");
});

test("CLI summaries distinguish a real deduplicated transfer, replay and corruption", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-notice-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input");
  const catalog = join(root, "private-catalog");
  await mkdir(input);
  for (const name of ["one.png", "two.png"]) await writeFile(join(input, name), bytes);
  const cli = fileURLToPath(new URL("native-import.mjs", import.meta.url));
  function run(action, code = 0) {
    const args = action === "check" ? [catalog] : [input, catalog];
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", cli, action, ...args],
      {
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
        timeout: 30000,
        encoding: "utf8",
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, code, child.stderr);
    assert.doesNotMatch(child.stdout + child.stderr, /private-|\.png|\.sqlite/i);
    return JSON.parse(child.stdout.trim().split("\n").at(-1));
  }
  assert.equal(run("stage").pages, 2);
  const pin = pinCatalog(catalog);
  const initial = run("check"),
    drain = run("resume"),
    checked = run("check");
  checkCatalogPin(catalog, pin);
  assert.equal(checked.verified, 1);
  assert.equal(transferNotice(initial, drain, checked), "complete");
  assert.equal(transferNotice(checked, run("resume"), run("check")), "unchanged");
  // Equal summary counts cannot identify a replacement. The caller must
  // validate the original catalog pin before using a result.
  const moved = join(root, "moved");
  await rename(catalog, moved);
  await cp(moved, catalog, { recursive: true });
  assert.deepEqual(run("check"), checked);
  assert.throws(() => checkCatalogPin(catalog, pin), /catalog changed/i);
  const objects = join(catalog, "objects");
  await writeFile(join(objects, (await readdir(objects))[0]), "damaged");
  assert.equal(transferNotice(initial, drain, run("check", 1)), "incomplete");
});
