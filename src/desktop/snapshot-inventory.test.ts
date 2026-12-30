import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openLocalLibrary } from "./local-library.ts";

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "vitrine-copy-audit-"));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const source = join(base, "source"),
    library = join(base, "library"),
    backup = join(base, "backup");
  for (const path of [source, library, backup]) await mkdir(path);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const image = (id: number) => Buffer.concat([png, Buffer.from([id])]);
  const db = await openLocalLibrary(library, source);
  closers.push(() => {
    try {
      db.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ERR_INVALID_STATE") throw error;
    }
  });
  return { source, library, backup, db, image };
}

test("offline recovery verifies all historical copies and excludes pending or abandoned bytes", async (t) => {
  const { source, library, backup, db, image } = await fixture(t);
  let digest: string, job: string;
  try {
    for (const [i, name] of ["page", "pending", "external"].entries())
      await writeFile(join(source, name + ".png"), image(i));
    await db.ingest(["page.png"], "copy");
    digest = String(db.list()[0].digest);
    await writeFile(join(source, "page.png"), image(3));
    await db.ingest(["page.png"], "copy");
    await db.ingest(["external.png"], "reference");
    job = await db.queueCopy(["pending.png"]);
    const stop = new AbortController();
    await assert.rejects(
      db.resumeCopy(job, stop.signal, () => stop.abort()),
      { name: "AbortError" },
    );
    await writeFile(join(library, "objects", ".incoming-" + randomUUID()), "busy");
    await writeFile(join(library, "objects", "f".repeat(64)), "unclaimed");
  } finally {
    db.close();
  }
  await rm(source, { recursive: true });
  const original = await openLocalLibrary(library);
  try {
    const [before, copy] = await Promise.all([original.verifyCopies(), original.snapshot(backup)]);
    assert.equal(before.queued, 1);
    assert.equal(before.staging, 1);
    assert.equal(before.unreferenced, 1);
    assert.equal(copy.objects, 2);
    assert.equal(copy.references, 1);
    assert.equal(copy.queued, 1);
    const restored = await openLocalLibrary(copy.directory);
    try {
      assert.ok(restored.hasPendingCopy(job));
      const report = await restored.verifyCopies();
      assert.deepEqual(report, {
        managed: 2,
        missing: 0,
        verified: 2,
        mismatched: 0,
        unreadable: 0,
        queued: 0,
        referenceOnly: 0,
        staging: 0,
        other: 0,
        unreferenced: 0,
        unreferencedBytes: 0,
      });
      // Damage only the superseded object in the recovery copy. Its latest
      // page and both original revisions must remain independently readable.
      await writeFile(join(copy.directory, "objects", digest), image(4));
      assert.deepEqual(await restored.verifyCopies(), { ...report, verified: 1, mismatched: 1 });
      await assert.rejects(restored.read(1), /damaged/);
      assert.deepEqual(await restored.read(2), image(3));
      assert.deepEqual(await original.read(1), image(0));
      assert.deepEqual(await original.verifyCopies(), before);
    } finally {
      restored.close();
    }
  } finally {
    original.close();
  }
});

for (const mode of ["reference", "copy"] as const) {
  test(
    "snapshot cancellation reaches long runs of " + mode + " revisions before a damaged tail",
    async (t) => {
      const { source, library, backup, db, image } = await fixture(t);
      await writeFile(join(source, "a.png"), image(0));
      await db.ingest(["a.png"], "copy");
      const writer = new DatabaseSync(join(library, "catalog.sqlite"));
      try {
        // Even the last revision must pass preflight before any copy.
        writer.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<4096)
        INSERT INTO history(name,digest,mode,bytes,width,height)
        SELECT name,CASE WHEN x=4096 THEN 'invalid' ELSE digest END,'${mode}',bytes,width,height
        FROM c CROSS JOIN history WHERE revision=1`);
        let copied = 0;
        await assert.rejects(
          db.snapshot(backup, { onCopy: () => copied++ }),
          /Invalid snapshot revision/,
        );
        assert.equal(copied, 0);
        // A duplicate with a conflicting shape passes the metadata scan but
        // fails during copying. A stop queued on the first copy must run
        // before the conflict even when no further object I/O is needed.
        writer.exec(`UPDATE history SET digest=(SELECT digest FROM history WHERE revision=1),
          mode='copy',width=width+1 WHERE digest='invalid'`);
        const stop = new AbortController();
        await assert.rejects(
          db.snapshot(backup, {
            signal: stop.signal,
            onCopy: () => {
              setImmediate(() => stop.abort());
            },
          }),
          { name: "AbortError" },
        );
        await assert.rejects(db.snapshot(backup), /Conflicting snapshot metadata/);
        for (const folder of await readdir(backup))
          assert.equal((await readdir(join(backup, folder))).includes("catalog.sqlite"), false);
        writer.exec("DELETE FROM history WHERE revision=4097");
        const copy = await db.snapshot(backup);
        assert.equal(copy.revisions, 4096);
        assert.equal(copy.objects, 1);
        assert.equal(copy.references, mode === "reference" ? 4095 : 0);
      } finally {
        writer.close();
      }
    },
  );
}
