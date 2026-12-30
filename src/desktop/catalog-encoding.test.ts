import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

for (const encoding of ["UTF-16le", "UTF-16be"]) {
  test(encoding + " preserves a leading BOM and refuses an unpaired surrogate", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vitrine-encoding-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const store = join(root, "catalog");
    const input = join(root, "source");
    const dest = join(root, "snapshots");
    for (const dir of [store, input, dest]) await mkdir(dir);
    // U+FEFF belongs to the name. A malformed high surrogate followed by
    // X may instead be converted by SQLite to the second file's scalar.
    const name = "\uFEFF\u{10058}.png";
    const alias = "\u{10058}.png";
    for (const file of [name, alias]) await writeFile(join(input, file), png);
    const broken = Buffer.from("\uD800X.png", "utf16le");
    if (encoding === "UTF-16be") broken.swap16();
    const peer = new DatabaseSync(join(store, "catalog.sqlite"));
    try {
      peer.exec(`PRAGMA encoding='${encoding}';
        CREATE TABLE history(revision INTEGER PRIMARY KEY, name TEXT NOT NULL,
          digest TEXT NOT NULL, mode TEXT NOT NULL, bytes INTEGER NOT NULL,
          width INTEGER NOT NULL, height INTEGER NOT NULL) STRICT;
        PRAGMA user_version=1`);
      assert.equal(peer.prepare("PRAGMA encoding").get()?.encoding, encoding);
      peer
        .prepare("INSERT INTO history VALUES(1,CAST(? AS TEXT),?,'reference',?,1,1)")
        .run(broken, createHash("sha256").update(png).digest("hex"), png.length);
      await assert.rejects(
        openLocalLibrary(store, input).then((db) => db.close()),
        /v1 source/i,
      );
      assert.equal(peer.prepare("PRAGMA user_version").get()?.user_version, 1);
      peer.prepare("UPDATE history SET name=?").run(name);
      const library = await openLocalLibrary(store, input);
      try {
        assert.equal(library.list()[0].name, name);
        assert.deepEqual(await library.read(1), png);
        const job = await library.queueCopy([name]);
        const snapshot = await library.snapshot(dest);
        const verified = await verifyRecoverySnapshot(snapshot.directory, snapshot.catalogDigest);
        assert.equal(verified.queued, 1);
        peer.prepare("UPDATE copy_queue SET name=CAST(? AS TEXT), prior=NULL").run(broken);
        await assert.rejects(library.resumeCopy(job), /invalid queued copy/i);
        assert.ok(library.hasPendingCopy(job));
        peer.prepare("UPDATE copy_queue SET name=?, prior=1").run(name);
        assert.equal(await library.resumeCopy(job), 1);
        assert.equal(library.list()[0].name, name);
        assert.deepEqual(await library.read(2), png);
      } finally {
        library.close();
      }
    } finally {
      peer.close();
    }
  });
}
