import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openLocalLibrary } from "./local-library.ts";
import { openOfflineBook } from "./offline-book.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);
const checker = fileURLToPath(new URL("../../scripts/verify-snapshot.mjs", import.meta.url));

for (const latest of ["reference", "copy"] as const) {
  test("identical snapshot counts preserve the latest " + latest + " offline", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "vitrine-counts-"));
    t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
    const input = join(base, "source");
    const live = join(base, "live");
    const backups = join(base, "backups");
    const working = join(base, "working");
    for (const path of [input, live, backups]) await mkdir(path);
    const names = ["page.png", "queued.png"];
    for (const name of names) await writeFile(join(input, name), png);

    const writer = await openLocalLibrary(live, input);
    let snapshot;
    try {
      // The same bytes appear in both revisions and both pages of one job.
      await writer.ingest([names[0]], latest === "copy" ? "reference" : "copy");
      await writer.ingest([names[0]], latest);
      await writer.queueCopy(names);
      assert.equal(writer.pendingCopies().length, 1);
      snapshot = await writer.snapshot(backups);
    } finally {
      writer.close();
    }
    await rename(input, input + "-away");
    await cp(snapshot.directory, working, { recursive: true });
    const check = spawnSync(
      process.execPath,
      ["--experimental-strip-types", checker, working, snapshot.catalogDigest],
      { encoding: "utf8" },
    );
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout.split("\n")[0]), {
      verified: true,
      revisions: 2,
      references: 1,
      queued: 2,
      objects: 1,
    });
    const book = await openOfflineBook(working);
    try {
      assert.equal(book.pages.length, 1);
      assert.equal(book.pages[0].requiresSource, latest === "reference");
      if (latest === "reference") {
        await assert.rejects(book.read(1), /reconnect/i);
        assert.equal(book.identity(1), null);
      } else {
        assert.deepEqual((await book.read(1)).bytes, png);
        assert.equal(book.identity(1)?.revision, 2);
      }
    } finally {
      book.close();
    }
  });
}
