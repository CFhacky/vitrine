import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, renameSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const second = Buffer.concat([png, Buffer.from("replacement")]);
const queued = Buffer.concat([png, Buffer.from("pending")]);

async function scratch(t: TestContext, parent: string) {
  const root = await mkdtemp(join(parent, "vitrine-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

// Set VITRINE_TEST_VOLUME to a writable scratch directory on another device
// than the OS temp directory. An explicit configuration must actually run.
test("detached snapshot crosses devices, rejects partial transport and resumes on the original source", async (t) => {
  const volume = process.env.VITRINE_TEST_VOLUME;
  if (!volume && process.platform !== "linux") return t.skip("Set VITRINE_TEST_VOLUME");
  const home = await scratch(t, tmpdir());
  const remote = await scratch(t, volume || "/dev/shm").catch((error) => {
    if (volume || !["ENOENT", "EACCES", "EROFS"].includes(error.code)) throw error;
    return undefined;
  });
  if (!remote) return t.skip("No writable /dev/shm");
  const homeDev = (await stat(home, { bigint: true })).dev;
  const remoteDev = (await stat(remote, { bigint: true })).dev;
  if (!volume && remoteDev === homeDev) return t.skip("Set VITRINE_TEST_VOLUME on a second device");
  assert.notEqual(remoteDev, homeDev, "Use a volume separate from the temp directory");
  const input = join(home, "source"),
    library = join(home, "library");
  await mkdir(input);
  await mkdir(library);
  for (const [name, bytes] of [
    ["first.png", png],
    ["linked.png", png],
    ["pending.png", queued],
  ] as const)
    await writeFile(join(input, name), bytes);
  const writer = await openLocalLibrary(library, input);
  const saved = await (async () => {
    try {
      await writer.ingest(["first.png"], "copy");
      await writeFile(join(input, "first.png"), second);
      await writer.ingest(["first.png"], "copy");
      await writer.ingest(["linked.png"], "reference");
      const id = await writer.queueCopy(["pending.png"]);
      return { id, ...(await writer.snapshot(remote)) };
    } finally {
      writer.close();
    }
  })();
  await rm(library, { recursive: true });
  const away = join(home, "disconnected");
  await rename(input, away);
  const expected = { revisions: 3, references: 1, objects: 2, queued: 1 };
  assert.deepEqual(await verifyRecoverySnapshot(saved.directory, saved.catalogDigest), expected);

  // Copy to another filesystem in two passes. A correct index alone must
  // never pass as a complete recovery, even when the latest page is present.
  const moved = join(home, "Recovered #50% 読");
  await mkdir(moved);
  await cp(join(saved.directory, "catalog.sqlite"), join(moved, "catalog.sqlite"));
  const objects = join(moved, "objects");
  await mkdir(objects);
  const sourceObjects = join(saved.directory, "objects");
  const copyObject = async (bytes: Buffer) => {
    const name = createHash("sha256").update(bytes).digest("hex");
    await cp(join(sourceObjects, name), join(objects, name));
  };
  await copyObject(second);
  await assert.rejects(verifyRecoverySnapshot(moved, saved.catalogDigest), /missing/);
  await copyObject(png);
  await rm(saved.directory, { recursive: true });
  assert.deepEqual(await verifyRecoverySnapshot(moved, saved.catalogDigest), expected);
  const offline = await openLocalLibrary(moved);
  try {
    assert.deepEqual(await offline.read(1), png);
    assert.deepEqual(await offline.read(2), second);
    await assert.rejects(offline.read(3), /volume unavailable/i);
    await assert.rejects(offline.resumeCopy(saved.id), /volume unavailable/i);
  } finally {
    offline.close();
  }
  // A directory with identical bytes at the original path is a different
  // source. Only reconnect the real one to finish the pending job.
  await cp(away, input, { recursive: true });
  await assert.rejects(openLocalLibrary(moved, input, "resume"), /different source/i);
  await rm(input, { recursive: true });
  await rename(away, input);
  const restored = await openLocalLibrary(moved, input, "resume");
  try {
    assert.deepEqual(await restored.read(3), png);
    assert.equal(await restored.resumeCopy(saved.id), 1);
    assert.deepEqual(await restored.read(4), queued);
    assert.deepEqual(restored.pendingCopies(), []);
    const after = await restored.snapshot(remote);
    assert.deepEqual(await verifyRecoverySnapshot(after.directory, after.catalogDigest), {
      revisions: 4,
      references: 1,
      objects: 3,
      queued: 0,
    });
  } finally {
    restored.close();
  }
});

test("a stale catalog handle cannot publish a snapshot after the catalog is replaced", async (t) => {
  if (process.platform === "win32") return t.skip("Requires renaming an open SQLite file");
  const home = await scratch(t, tmpdir());
  const root = join(home, "library"),
    input = join(home, "input"),
    dest = join(home, "snapshots");
  for (const dir of [root, input, dest]) await mkdir(dir);
  await writeFile(join(input, "a.png"), png);
  const writer = await openLocalLibrary(root, input);
  try {
    await writer.ingest(["a.png"], "copy");
  } finally {
    writer.close();
  }
  const catalog = join(root, "catalog.sqlite");
  const away = join(root, "original");
  const offline = await openLocalLibrary(root);
  try {
    await assert.rejects(
      offline.snapshot(dest, {
        onCopy() {
          renameSync(catalog, away);
          copyFileSync(away, catalog);
        },
      }),
      /catalog file changed/i,
    );
    const partials = await readdir(dest);
    assert.equal(partials.length, 1);
    assert.ok(!(await readdir(join(dest, partials[0]))).includes("catalog.sqlite"));
    await assert.rejects(offline.snapshot(dest), /catalog file changed/i);
    assert.deepEqual(await readdir(dest), partials);
  } finally {
    offline.close();
  }
  const reopened = await openLocalLibrary(root);
  try {
    const { directory, catalogDigest } = await reopened.snapshot(dest);
    assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 1);
  } finally {
    reopened.close();
  }
});
