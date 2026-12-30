import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile, stat } from "node:fs/promises";
import { readdirSync, writeFileSync } from "node:fs";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";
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
  const { directory, catalogDigest, ...summary } = await db.snapshot(dest);
  assert.match(catalogDigest, /^[0-9a-f]{64}$/);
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

test("verify a moved copy without a source, sidecar writes or job execution", async (t) => {
  const { db, input, dest } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const moved = join(dest, "Moved #100% 日本");
  await rename(directory, moved);
  await rm(input, { recursive: true });
  const catalog = join(moved, "catalog.sqlite");
  const files = () => readdir(moved).then((entries) => entries.sort());
  const before = await readFile(catalog);
  const controller = new AbortController();
  await assert.rejects(
    verifyRecoverySnapshot(moved, catalogDigest, {
      signal: controller.signal,
      onVerified: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
  const counts: number[] = [];
  assert.deepEqual(
    await verifyRecoverySnapshot(moved, catalogDigest, {
      onVerified: (n) => counts.push(n),
    }),
    { revisions: 4, references: 1, queued: 1, objects: 2 },
  );
  assert.deepEqual(counts, [1, 2]);
  assert.deepEqual(await files(), ["catalog.sqlite", "objects"]);
  assert.deepEqual(await readFile(catalog), before);
  assert.equal(db.pendingCopies().length, 1);
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    await writeFile(catalog + suffix, "keep");
    await assert.rejects(verifyRecoverySnapshot(moved, catalogDigest), /recovery files/);
    assert.equal(await readFile(catalog + suffix, "utf8"), "keep");
    await rm(catalog + suffix);
  }
  await writeFile(catalog, Buffer.concat([before, Buffer.from("other")]));
  await assert.rejects(verifyRecoverySnapshot(moved, catalogDigest), /saved digest/);
});

test("detached verification rejects missing, damaged and changed-after-read objects", async (t) => {
  const { db, dest } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const objects = join(directory, "objects");
  const file = join(objects, String(db.list()[0].digest));
  const verify = () => verifyRecoverySnapshot(directory, catalogDigest);
  await writeFile(file, png);
  await assert.rejects(verify(), /damaged/);
  await rm(file);
  await assert.rejects(verify(), /missing/);
  await writeFile(file, other);
  await writeFile(join(objects, "unexpected"), "keep");
  await assert.rejects(verify(), /Unexpected files/);
  await rm(join(objects, "unexpected"));
  await assert.rejects(
    verifyRecoverySnapshot(directory, catalogDigest, {
      onVerified(n) {
        if (n === 2) writeFileSync(file, png);
      },
    }),
    /changed/,
  );
});

test("snapshot checker reports counts, flags external dependencies and suppresses paths on failure", async (t) => {
  const { db, dest } = await fixture(t);
  const { directory, catalogDigest } = await db.snapshot(dest);
  const script = fileURLToPath(new URL("../../scripts/verify-snapshot.mjs", import.meta.url));
  const run = (dir: string, digest: string) => {
    const check = spawnSync(process.execPath, ["--experimental-strip-types", script, dir, digest], {
      encoding: "utf8",
    });
    assert.equal(check.stderr.includes(dir) || check.stdout.includes(dir), false);
    assert.equal(check.stderr.includes(digest) || check.stdout.includes(digest), false);
    return check;
  };
  const ok = run(directory, catalogDigest);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout.split("\n")[0]), {
    verified: true,
    revisions: 4,
    references: 1,
    queued: 1,
    objects: 2,
  });
  assert.match(ok.stdout, /original source/);
  assert.equal(run(join(directory, "private-volume"), catalogDigest).status, 1);
  assert.equal(run(directory, "0".repeat(64)).status, 1);
  assert.equal(run(directory, "bad-digest").status, 2);
});
