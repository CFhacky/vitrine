import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  link,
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
import { DatabaseSync } from "node:sqlite";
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

test("A second process cannot publish between the final check and rename, even on crash", async (t) => {
  // Close the observer before the fixture removes its directory.
  const observer: { db?: DatabaseSync } = {};
  t.after(() => observer.db?.close());
  const { dir, open, marker } = await fixture(t);
  const catalog = new DatabaseSync(join(dir, "catalog.sqlite"), { readOnly: true });
  observer.db = catalog;
  const version = catalog.prepare("PRAGMA data_version");
  const before = version.get()?.data_version;
  const session = await open();
  await session.read(2);
  const module = new URL("./offline-resume.ts", import.meta.url).href;
  // Suspend only the child at the actual publication call. The parent
  // must fail fast, then be able to retry after an unclean child exit.
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { openResumableBook } from ${JSON.stringify(module)};
      const book = await openResumableBook(process.argv[1]);
      await book.read(1);
      fs.renameSync = () => {
        fs.writeSync(1, "publishing");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      };
      syncBuiltinESMExports();
      book.remember(1);
    `,
      dir,
    ],
    { timeout: 15000 },
  );
  const stopped = once(child, "exit");
  try {
    const state = await Promise.race([
      once(child.stdout, "data").then(([chunk]) => chunk.toString()),
      stopped.then(() => "exited early"),
    ]);
    assert.equal(state, "publishing");
    assert.throws(() => session.remember(2), /Could not save/);
    assert.deepEqual(session.resume(), { status: "none" });
  } finally {
    child.kill("SIGKILL");
    await stopped;
  }
  session.remember(2);
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
  assert.equal((await readFile(marker + ".lock")).length, 0);
  assert.equal(
    version.get()?.data_version,
    before,
    "Saving progress must leave the catalog unchanged",
  );
});

test("Refuse unrelated files, links and recovery files at the marker lock", async (t) => {
  const { dir, open, marker } = await fixture(t);
  const session = await open();
  await session.read(1);
  session.remember(1);
  const original = await readFile(marker);
  await session.read(2);
  const lock = marker + ".lock";
  await rm(lock);
  const other = join(dir, "other");
  await writeFile(other, "");
  await symlink(other, lock, "file");
  assert.throws(() => session.remember(2), /Could not save/);
  await rm(lock);
  await link(other, lock);
  assert.throws(() => session.remember(2), /Could not save/);
  await rm(lock);
  await writeFile(lock, "unrelated");
  assert.throws(() => session.remember(2), /Could not save/);
  assert.equal(await readFile(lock, "utf8"), "unrelated");
  await rm(lock);
  await writeFile(lock + "-journal", "unrelated");
  assert.throws(() => session.remember(2), /Could not save/);
  assert.equal(await readFile(lock + "-journal", "utf8"), "unrelated");
  assert.deepEqual(await readFile(marker), original);
  assert.deepEqual(session.resume(), { status: "ready", ordinal: 1 });
});

test("A replaced staging file is neither published nor removed on a failed marker commit", async (t) => {
  const { dir, marker, open } = await fixture(t);
  const book = await open();
  await book.read(1);
  book.remember(1);
  const saved = await readFile(marker);
  const entry = new URL("./offline-resume.ts", import.meta.url).href;
  // Simulate a file replacement after sync without patching this test process.
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import { join } from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      import { openResumableBook } from ${JSON.stringify(entry)};
      const dir = process.argv[1];
      const book = await openResumableBook(dir);
      await book.read(2);
      const sync = fs.fsyncSync;
      let staged;
      fs.fsyncSync = (fd) => {
        sync(fd);
        const name = fs.readdirSync(dir).find((n) => n.startsWith(".vitrine-resume-v1-"));
        staged = join(dir, name);
        fs.renameSync(staged, staged + ".moved");
        fs.writeFileSync(staged, "unrelated");
      };
      syncBuiltinESMExports();
      for (const blocked of [false, true]) {
        if (blocked) fs.writeFileSync(join(dir, ".vitrine-resume-v1.lock-journal"), "unrelated");
        assert.throws(() => book.remember(2), /Could not save/);
        assert.equal(fs.readFileSync(staged, "utf8"), "unrelated");
        fs.unlinkSync(staged);
        fs.unlinkSync(staged + ".moved");
      }
      book.close();
    `,
      dir,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(await readFile(marker), saved);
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

test("the last saved ordinal cannot validate a superseded bookmark", async (t) => {
  const { writer, open, marker } = await fixture(t);
  const reader = await open();
  await reader.read(2);
  reader.remember(2);
  assert.deepEqual(reader.resume(), { status: "ready", ordinal: 2 });
  const prior = await readFile(marker);
  // Same bytes and same name, but the live revision is no longer managed.
  await writer.ingest(["10.png"], "reference");
  assert.deepEqual(reader.resume(), { status: "unavailable" });
  await reader.read(1);
  assert.throws(() => reader.remember(1), /Could not save/);
  assert.deepEqual(await readFile(marker), prior);
});

test("replacing a deleted marker preserves progress updates under NTFS timestamp tunneling", async (t) => {
  const { open, marker } = await fixture(t);
  const book = await open();
  await book.read(1);
  book.remember(1);
  assert.deepEqual(book.resume(), { status: "ready", ordinal: 1 });
  // Removing and immediately recreating the same marker name triggers NTFS
  // CreationTime tunneling on Windows; the next save must still succeed.
  await rm(marker);
  assert.deepEqual(book.resume(), { status: "none" });
  await book.read(2);
  book.remember(2);
  assert.deepEqual(book.resume(), { status: "ready", ordinal: 2 });
  await book.read(1);
  book.remember(1);
  assert.deepEqual(book.resume(), { status: "ready", ordinal: 1 });
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 1 });
});
