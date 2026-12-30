import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import { readdirSync, writeFileSync } from "node:fs";
import { openLocalLibrary } from "./local-library.ts";
import { openResumableBook } from "./offline-resume.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const other = Buffer.concat([png, Buffer.from("second")]);
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vitrine-checkpoint-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(dir, "source"),
    root = join(dir, "managed"),
    dest = join(dir, "offline");
  for (const path of [input, root, dest]) await mkdir(path);
  for (const name of ["a.png", "b.png", "link.png", "queued.png"])
    await writeFile(join(input, name), png);
  const db = await openLocalLibrary(root, input);
  t.after(() => db.close());
  await db.ingest(["a.png", "b.png"], "copy");
  const revision = Number(db.list()[0].revision);
  await writeFile(join(input, "a.png"), other);
  await db.ingest(["a.png"], "copy");
  await db.ingest(["link.png"], "reference");
  const pending = await db.queueCopy(["queued.png"]);
  return { db, input, root, dest, revision, pending };
}
test("independent offline snapshot includes history, committed WAL, references and resumable queue", async (t) => {
  const { db, root, input, dest, revision, pending } = await fixture(t);
  const { directory, ...summary } = await db.snapshot(dest);
  assert.deepEqual(summary, {
    revisions: 4,
    references: 1,
    objects: 2,
    queued: 1,
    bytes: png.length + other.length,
  });
  const saved = await openLocalLibrary(directory);
  try {
    const [a, b, link] = saved.list();
    const key = String(b.digest);
    assert.notEqual(
      (await stat(join(root, "objects", key))).ino,
      (await stat(join(directory, "objects", key))).ino,
    );
    await writeFile(join(root, "objects", key), "damaged");
    assert.deepEqual(await saved.read(revision), png);
    assert.deepEqual(await saved.read(Number(a.revision)), other);
    assert.deepEqual(await saved.read(Number(b.revision)), png);
    await assert.rejects(saved.read(Number(link.revision)), /volume unavailable/);
    assert.deepEqual(
      saved.pendingCopies().map((row) => ({ ...row })),
      [{ id: pending, pages: 1 }],
    );
  } finally {
    saved.close();
  }
  const restored = await openLocalLibrary(directory, input, "resume");
  try {
    assert.equal(await restored.resumeCopy(pending), 1);
    assert.deepEqual(restored.pendingCopies(), []);
    assert.equal(db.pendingCopies().length, 1);
  } finally {
    restored.close();
  }
});

test("cancellation, damaged originals and replaced staging files cannot publish a catalog", async (t) => {
  const { db, root, input, dest } = await fixture(t);
  for (const parent of [input, root, join(root, "objects")])
    await assert.rejects(db.snapshot(parent), /outside/);
  const stop = new AbortController();
  await assert.rejects(db.snapshot(dest, { signal: stop.signal, onCopy: () => stop.abort() }), {
    name: "AbortError",
  });
  const earlier = await readdir(dest);
  await assert.rejects(
    db.snapshot(dest, {
      onCopy: (n) => {
        if (n !== 1) return;
        const folder = readdirSync(dest).find((name) => !earlier.includes(name))!;
        const target = join(dest, folder, "objects");
        writeFileSync(join(target, readdirSync(target)[0]), "tampered");
      },
    }),
    /Snapshot object changed/,
  );
  await writeFile(join(root, "objects", String(db.list()[0].digest)), png);
  await assert.rejects(db.snapshot(dest), /changed or damaged/);
  for (const folder of await readdir(dest))
    assert.equal((await readdir(join(dest, folder))).includes("catalog.sqlite"), false);
  assert.equal(db.list().length, 3);
});

test("a queue change after SQLite backup remains local to the live catalog", async (t) => {
  const { db, dest, pending } = await fixture(t);
  const { directory } = await db.snapshot(dest, {
    onCopy: (n) => {
      if (n === 1) db.cancelCopy(pending);
    },
  });
  assert.equal(db.pendingCopies().length, 0);
  const saved = await openLocalLibrary(directory);
  try {
    assert.equal(saved.pendingCopies().length, 1);
  } finally {
    saved.close();
  }
});

test("The same revision in a restored catalog needs its own offline bookmark", async (t) => {
  const { db, root, dest, input } = await fixture(t);
  const marker = ".vitrine-resume-v1";
  const original = await openResumableBook(root);
  try {
    await original.read(2);
    original.remember(2);
    const prior = await readFile(join(root, marker));
    const { directory } = await db.snapshot(dest);
    await rm(input, { recursive: true });
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(marker)),
      [],
    );
    const copy = await openResumableBook(directory);
    const saved = join(directory, marker);
    try {
      assert.deepEqual(copy.resume(), { status: "none" });
      // Manually transferring the original marker cannot silently advance the copy.
      await writeFile(saved, prior);
      assert.deepEqual(copy.resume(), { status: "unavailable" });
      await rm(saved);
      assert.deepEqual(copy.resume(), { status: "none" });
      await copy.read(2);
      copy.remember(2);
      assert.notDeepEqual(await readFile(saved), prior);
      await copy.read(1);
      copy.remember(1);
    } finally {
      copy.close();
    }
    const reopened = await openResumableBook(directory);
    try {
      assert.deepEqual(reopened.resume(), { status: "ready", ordinal: 1 });
      assert.deepEqual(original.resume(), { status: "ready", ordinal: 2 });
      assert.deepEqual(await readFile(join(root, marker)), prior);
    } finally {
      reopened.close();
    }
  } finally {
    original.close();
  }
});
