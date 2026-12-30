import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";
import { openResumableBook } from "./offline-resume.ts";

function journalMode(directory: string) {
  const db = new DatabaseSync(join(directory, "catalog.sqlite"), { readOnly: true });
  try {
    return db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  } finally {
    db.close();
  }
}

test("a standalone snapshot opens on read-only storage without creating WAL sidecars", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "vitrine-readonly-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(base, "source"),
    root = join(base, "live"),
    target = join(base, "backup #1");
  for (const folder of [input, root, target]) await mkdir(folder);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  for (const name of ["1.png", "2.png"]) await writeFile(join(input, name), png);
  const live = await openLocalLibrary(root, input);
  try {
    await live.ingest(["1.png"], "copy");
    const id = await live.queueCopy(["2.png"]);
    const { directory, catalogDigest } = await live.snapshot(target);
    const file = join(directory, "catalog.sqlite");
    assert.equal(journalMode(root), "wal");
    // The directory cannot host a transient -shm or -wal on read-only media.
    // Still assert the journal and exact filenames on Windows and as root.
    const restrict = process.platform !== "win32";
    try {
      if (restrict) {
        await chmod(file, 0o400);
        await chmod(directory, 0o500);
      }
      // Reading and checking transferable progress require no marker or lock.
      // A transient stage would also change the directory modification time.
      const before = (await stat(directory, { bigint: true })).mtimeNs;
      const reader = await openResumableBook(directory);
      try {
        assert.deepEqual(reader.resume(), { status: "none" });
        assert.deepEqual((await reader.read(1)).bytes, png);
        assert.equal(reader.transferPosition(), null);
      } finally {
        reader.close();
      }
      assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 1);
      assert.equal((await stat(directory, { bigint: true })).mtimeNs, before);
      const offline = await openLocalLibrary(directory);
      try {
        assert.deepEqual(await offline.read(1), png);
        assert.ok(offline.hasPendingCopy(id));
        assert.equal((await offline.snapshot(target)).objects, 1);
      } finally {
        offline.close();
      }
      assert.equal(journalMode(directory), "delete");
      assert.deepEqual((await readdir(directory)).sort(), ["catalog.sqlite", "objects"]);
    } finally {
      if (restrict) {
        await chmod(directory, 0o700);
        await chmod(file, 0o600);
      }
    }
    const restored = await openLocalLibrary(directory, input);
    try {
      assert.equal(journalMode(directory), "wal");
      assert.equal(await restored.resumeCopy(id), 1);
      assert.ok(live.hasPendingCopy(id));
    } finally {
      restored.close();
    }
  } finally {
    live.close();
  }
});
