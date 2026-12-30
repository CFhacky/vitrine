import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openLocalLibrary } from "./local-library.ts";
import { openResumableBook } from "./offline-resume.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "vitrine-marker-"));
  const dir = join(base, "catalog"),
    source = join(base, "source"),
    marker = join(dir, ".vitrine-resume-v1");
  await mkdir(dir);
  await mkdir(source);
  for (const name of ["1.png", "2.png", "10.png", "11.png"])
    await writeFile(join(source, name), png);
  const writer = await openLocalLibrary(dir, source);
  const sessions: Awaited<ReturnType<typeof openResumableBook>>[] = [];
  t.after(async () => {
    sessions.forEach((book) => book.close());
    writer.close();
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  await writer.ingest(["10.png", "2.png"], "copy");
  await writer.ingest(["11.png"], "reference");
  const open = async () => {
    const session = await openResumableBook(dir);
    sessions.push(session);
    return session;
  };
  return { dir, source, writer, open, marker };
}

test("Read positions survive inserts with identical bytes, references and source disconnect", async (t) => {
  const { source, writer, open, marker } = await fixture(t);
  const first = await open();
  assert.deepEqual(first.resume(), { status: "none" });
  assert.throws(() => first.remember(2), /before saving/);
  await first.read(2);
  assert.deepEqual(first.resume(), { status: "none" });
  await writer.ingest(["1.png"], "copy");
  first.remember(2);
  assert.doesNotMatch(await readFile(marker, "utf8"), /png|source|catalog/);
  first.close();
  await rm(source, { recursive: true });
  const fresh = await open();
  assert.deepEqual(fresh.resume(), { status: "ready", ordinal: 3 });
  await assert.rejects(fresh.read(4), /Reconnect/);
  assert.throws(() => fresh.remember(4), /before saving/);
  assert.deepEqual(fresh.resume(), { status: "ready", ordinal: 3 });
});

test("Replacement and reversion never redirect to a different revision or duplicate digest", async (t) => {
  const { source, writer, open } = await fixture(t);
  const book = await open();
  await book.read(2);
  book.remember(2);
  for (const bytes of [Buffer.concat([png, Buffer.from("changed")]), png]) {
    await writeFile(join(source, "10.png"), bytes);
    await writer.ingest(["10.png"], "copy");
    assert.deepEqual((await open()).resume(), { status: "unavailable" });
  }
});

test("A marker from a separate identical catalog stays unresolved", async (t) => {
  const a = await fixture(t),
    b = await fixture(t);
  const book = await a.open();
  await book.read(1);
  book.remember(1);
  await copyFile(a.marker, b.marker);
  const copied = await b.open();
  assert.deepEqual(copied.resume(), { status: "unavailable" });
  await copied.read(2);
  assert.throws(() => copied.remember(2), /Could not save/);
  assert.deepEqual(await readFile(b.marker), await readFile(a.marker));
});

test("manual reads cannot overwrite a marker with a valid shape but the wrong digest", async (t) => {
  const { open, marker } = await fixture(t);
  const first = await open();
  await first.read(1);
  first.remember(1);
  const saved = await readFile(marker, "utf8");
  const damaged = saved.slice(0, -1) + (saved.endsWith("0") ? "1" : "0");
  await writeFile(marker, damaged);
  const fresh = await open();
  await fresh.read(2);
  assert.throws(() => fresh.remember(2), /Could not save/);
  assert.deepEqual(fresh.resume(), { status: "unavailable" });
  assert.equal(await readFile(marker, "utf8"), damaged);
  await writeFile(marker, saved);
  assert.deepEqual(fresh.resume(), { status: "ready", ordinal: 1 });
  await fresh.read(2);
  fresh.remember(2);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
});

test("a pinned book cannot overwrite another window's bookmark for a newly added page", async (t) => {
  const { open, writer } = await fixture(t);
  const pinned = await open();
  await writer.ingest(["1.png"], "copy");
  const fresh = await open();
  await fresh.read(1);
  fresh.remember(1);
  assert.deepEqual(pinned.resume(), { status: "unavailable" });
  await pinned.read(2);
  assert.throws(() => pinned.remember(2), /Could not save/);
  assert.deepEqual(fresh.resume(), { status: "ready", ordinal: 1 });
});

test("Malformed or linked progress cannot overwrite another file or block manual reads", async (t) => {
  const { dir, marker, open } = await fixture(t);
  const book = await open();
  await writeFile(marker, "not a bookmark");
  assert.deepEqual(book.resume(), { status: "unavailable" });
  await book.read(1);
  assert.throws(() => book.remember(1), /Could not save/);
  const other = join(dir, "other");
  await rename(marker, other);
  await symlink(other, marker, "file");
  assert.deepEqual(book.resume(), { status: "unavailable" });
  assert.throws(() => book.remember(1), /Could not save/);
  assert.equal(await readFile(other, "utf8"), "not a bookmark");
  book.close();
  assert.throws(() => book.remember(1), /closed/);
});

test("Late confirmation in a second window and cancelled reads cannot overwrite progress", async (t) => {
  const { open } = await fixture(t);
  const a = await open(),
    b = await open();
  await b.read(2);
  await a.read(1);
  a.remember(1);
  assert.throws(() => b.remember(2), /Could not save/);
  assert.deepEqual(b.resume(), { status: "ready", ordinal: 1 });
  const signal = AbortSignal.abort();
  await assert.rejects(b.read(2, signal), { name: "AbortError" });
  assert.throws(() => b.remember(2), /before saving/);
  assert.deepEqual(a.resume(), { status: "ready", ordinal: 1 });
  await b.read(2);
  b.remember(2);
  assert.deepEqual(a.resume(), { status: "ready", ordinal: 2 });
});

test("Refreshing another window's progress cannot authorize a stale paint", async (t) => {
  const { open, marker } = await fixture(t);
  const first = await open(),
    late = await open();
  await first.read(1);
  const pending = late.read(2);
  first.remember(1);
  const newer = await readFile(marker);
  assert.deepEqual(late.resume(), { status: "ready", ordinal: 1 });
  await pending;
  assert.throws(() => late.remember(2), /before saving|Could not save/);
  assert.deepEqual(await readFile(marker), newer);
  await late.read(2);
  late.remember(2);
  assert.deepEqual(first.resume(), { status: "ready", ordinal: 2 });
  assert.throws(() => first.remember(1), /before saving|Could not save/);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
});

test("A superseded pinned page cannot erase a different, still-resolvable bookmark", async (t) => {
  const { source, writer, open, marker } = await fixture(t);
  const stale = await open();
  await stale.read(1);
  stale.remember(1);
  const prior = await readFile(marker);
  await stale.read(2);
  await writeFile(join(source, "10.png"), Buffer.concat([png, Buffer.from("replacement")]));
  await writer.ingest(["10.png"], "copy");
  assert.throws(() => stale.remember(2), /unavailable|Could not save/);
  assert.deepEqual(await readFile(marker), prior);
  const fresh = await open();
  assert.deepEqual(fresh.resume(), { status: "ready", ordinal: 1 });
  await fresh.read(2);
  fresh.remember(2);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
});

test("An unavailable marker keeps manual reads working and a repaired marker can be saved", async (t) => {
  const { open, marker } = await fixture(t);
  const book = await open();
  await book.read(1);
  book.remember(1);
  const saved = await readFile(marker);
  const oversized = Buffer.alloc(82, 65);
  await writeFile(marker, oversized);
  assert.deepEqual(book.resume(), { status: "unavailable" });
  await book.read(2);
  assert.throws(() => book.remember(2), /Could not save/);
  assert.deepEqual(await readFile(marker), oversized);
  await writeFile(marker, saved);
  assert.deepEqual(book.resume(), { status: "ready", ordinal: 1 });
  book.remember(2);
  assert.deepEqual(book.resume(), { status: "ready", ordinal: 2 });
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
});

test("cancelling during decode cannot move the offline bookmark after a completed read", async (t) => {
  const { open } = await fixture(t);
  const book = await open();
  await book.read(1);
  book.remember(1);
  const turn = new AbortController();
  await book.read(2, turn.signal);
  // Native bytes arrived, but the user left while the renderer decoded.
  turn.abort();
  assert.throws(() => book.remember(2), /before saving/);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 1 });
  await book.read(2);
  book.remember(2);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
});

function competingWriter(dir: string, exitBeforeRename = false) {
  const entry = new URL("./offline-resume.ts", import.meta.url).href;
  return spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { openResumableBook } from ${JSON.stringify(entry)};
      const book = await openResumableBook(process.argv[1]);
      try {
        await book.read(2);
        if (${exitBeforeRename}) {
          fs.renameSync = () => process.exit(37);
          syncBuiltinESMExports();
        }
        book.remember(2);
      } catch (error) {
        if (error.message !== "Could not save offline reading progress.") throw error;
        process.exitCode = 42;
      } finally {
        book.close();
      }`,
      dir,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
}

test("another process cannot save between the marker comparison and rename", async (t) => {
  const { dir, open, marker } = await fixture(t);
  const book = await open();
  await book.read(1);
  let contender: ReturnType<typeof competingWriter> | undefined;
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === marker) contender = competingWriter(dir);
    rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    book.remember(1);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.ok(contender);
  assert.equal(contender.status, 42, contender.stderr);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 1 });
  assert.equal(competingWriter(dir).status, 0);
  assert.deepEqual(book.resume(), { status: "ready", ordinal: 2 });
});

test("an interrupted marker rename keeps the old position and releases the writer lock", async (t) => {
  const { dir, open, marker } = await fixture(t);
  const book = await open();
  await book.read(1);
  book.remember(1);
  const saved = await readFile(marker);
  const child = competingWriter(dir, true);
  assert.equal(child.status, 37, child.stderr);
  assert.deepEqual(await readFile(marker), saved);
  await book.read(2);
  book.remember(2);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
});

test("manual reads need no lock and a conflicting lock file is left untouched", async (t) => {
  const { open, marker } = await fixture(t);
  const lock = marker + ".lock";
  const book = await open();
  await book.read(1);
  assert.equal(fs.existsSync(lock), false);
  for (const path of [lock, lock + "-journal", lock + "-wal", lock + "-shm"]) {
    await writeFile(path, "other", { flag: "wx" });
    assert.throws(() => book.remember(1), /Could not save/);
    assert.deepEqual(book.resume(), { status: "none" });
    assert.equal(await readFile(path, "utf8"), "other");
    fs.unlinkSync(path);
  }
  book.remember(1);
  assert.equal((await readFile(lock)).length, 0);
});
