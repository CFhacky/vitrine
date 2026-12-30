import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  const dir = await mkdtemp(join(tmpdir(), "vitrine-bookmark-"));
  const catalog = join(dir, "catalog"),
    input = join(dir, "input");
  await mkdir(catalog);
  await mkdir(input);
  const files = ["1.png", "2.png", "3.png"];
  for (const file of files) await writeFile(join(input, file), png);
  const writer = await openLocalLibrary(catalog, input);
  try {
    await writer.ingest(files, "copy");
  } finally {
    writer.close();
  }
  const opened: Awaited<ReturnType<typeof openResumableBook>>[] = [];
  t.after(async () => {
    for (const session of opened) session.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const open = async () => {
    const session = await openResumableBook(catalog);
    opened.push(session);
    return session;
  };
  return { catalog, input, open, marker: join(catalog, ".vitrine-resume-v1") };
}

test("offline progress survives an interrupted v1 upgrade and the successful retry", async (t) => {
  const { catalog, input, marker, open } = await fixture(t);
  const db = new DatabaseSync(join(catalog, "catalog.sqlite"));
  db.exec("DROP TABLE source_binding; PRAGMA user_version=1");
  db.close();
  const legacy = await open();
  await legacy.read(2);
  legacy.remember(2);
  const bytes = await readFile(marker);
  const exec = DatabaseSync.prototype.exec;
  const stop = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (sql.includes("user_version=2")) throw Error("Upgrade interrupted");
      return exec.call(this, sql);
    },
  );
  await assert.rejects(openLocalLibrary(catalog, input), /Upgrade interrupted/);
  stop.mock.restore();
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
  (await openLocalLibrary(catalog, input)).close();
  assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 2 });
  assert.deepEqual(await readFile(marker), bytes);
});

for (const refresh of [false, true]) {
  test(
    "revisiting the same page in a new window invalidates an old paint " +
      (refresh ? "after refresh" : "before refresh"),
    async (t) => {
      const { open, marker } = await fixture(t);
      const newer = await open();
      await newer.read(1);
      newer.remember(1);
      const original = await readFile(marker);
      const stale = await open();
      await stale.read(3);
      for (const target of [2, 1]) {
        await newer.read(target);
        newer.remember(target);
      }
      assert.deepEqual(await readFile(marker), original);
      if (refresh) assert.deepEqual(stale.resume(), { status: "ready", ordinal: 1 });
      assert.throws(() => stale.remember(3), /before saving|Could not save/);
      assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 1 });
      assert.deepEqual(stale.resume(), { status: "ready", ordinal: 1 });
      await stale.read(3);
      stale.remember(3);
      assert.deepEqual((await open()).resume(), { status: "ready", ordinal: 3 });
    },
  );
}
