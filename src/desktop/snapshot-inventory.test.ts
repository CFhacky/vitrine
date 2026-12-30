import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openLocalLibrary } from "./local-library.ts";

test("offline recovery verifies all historical copies and excludes pending or abandoned bytes", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "vitrine-copy-audit-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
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
