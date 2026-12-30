import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openLocalLibrary } from "./local-library.ts";
import { openOfflineBook } from "./offline-book.ts";
import { createOfflineReader } from "./offline-reader.ts";

test("Offline navigation keeps explicit gaps and stops on a missing managed object between healthy pages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-turns-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "source"),
    storage = join(root, "storage");
  await mkdir(storage);
  const chapterNames = ["c1", "c2", "c10"];
  for (const chapter of chapterNames) await mkdir(join(input, chapter), { recursive: true });
  const files = [
    "c1/1.png",
    "c1/2.png",
    "c1/3.png",
    "c2/1.png",
    "c10/1.png",
    "c10/2.png",
    "c10/3.png",
  ];
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const bytes = files.map((_, i) => Buffer.concat([png, Buffer.from([i])]));
  const catalog = await openLocalLibrary(storage, input);
  const managed = [1, 4, 5];
  let object: string;
  try {
    for (const [i, file] of files.entries()) await writeFile(join(input, file), bytes[i]);
    await catalog.ingest(
      managed.map((i) => files[i]),
      "copy",
    );
    // A prior managed revision must not fill the newer disconnected gap.
    await catalog.ingest([files[2]], "copy");
    await catalog.ingest(
      files.filter((_, i) => !managed.includes(i)),
      "reference",
    );
    object = join(
      storage,
      "objects",
      String(catalog.list().find((row) => row.name === files[4])!.digest),
    );
  } finally {
    catalog.close();
  }
  await rm(input, { recursive: true });
  const book = await openOfflineBook(storage);
  const reads: number[] = [];
  let painted: Buffer | undefined;
  function clear() {
    painted = undefined;
  }
  const reader = createOfflineReader(book, {
    async show(n) {
      clear();
      reads.push(n);
      painted = (await book.read(n)).bytes;
    },
    cancel: clear,
    dispose: clear,
  });
  try {
    assert.deepEqual(await reader.turn(1), {
      status: "shown",
      ordinal: 2,
      chapter: 1,
      page: 2,
      skipped: 1,
    });
    assert.deepEqual(painted, bytes[1]);
    assert.deepEqual(await reader.turn(-1), { status: "boundary", skipped: 1 });
    assert.deepEqual(painted, bytes[1]);
    assert.deepEqual(await reader.goTo(3), {
      status: "offline",
      ordinal: 3,
      chapter: 1,
      page: 3,
      skipped: 0,
    });
    assert.equal(painted, undefined);
    assert.equal((await reader.retry()).status, "offline");
    await rename(object, object + "-missing");
    assert.deepEqual(await reader.turn(1), {
      status: "unavailable",
      ordinal: 5,
      chapter: 3,
      page: 1,
      skipped: 1,
    });
    assert.equal(painted, undefined);
    assert.deepEqual(reads, [2, 5]);
    await rename(object + "-missing", object);
    assert.deepEqual(await reader.retry(), {
      status: "shown",
      ordinal: 5,
      chapter: 3,
      page: 1,
      skipped: 0,
    });
    assert.deepEqual(painted, bytes[4]);
    assert.equal((await reader.turn(1)).status, "shown");
    assert.deepEqual(painted, bytes[5]);
    assert.deepEqual(await reader.turn(1), { status: "boundary", skipped: 1 });
    assert.deepEqual(painted, bytes[5]);
    assert.deepEqual(reads, [2, 5, 5, 6]);
  } finally {
    reader.close();
  }
  await assert.rejects(book.read(2), /closed/);
});

test("every seven-page gap pattern stops at the nearest managed ordinal in either direction", async () => {
  const ordinals = [1, 2, 3, 4, 5, 6, 7];
  for (let mask = 0; mask < 128; mask++) {
    const pages = ordinals.map((_, i) => ({
      chapter: 1 + Math.floor(i / 3),
      page: (i % 3) + 1,
      requiresSource: Boolean(mask & (1 << i)),
    }));
    for (const cursor of [0, ...ordinals])
      for (const direction of [-1, 1] as const) {
        const order = ordinals.filter((n) => (direction > 0 ? n > cursor : n < cursor));
        if (direction < 0) order.reverse();
        const next = order.find((n) => !pages[n - 1].requiresSource);
        for (const failed of [true, false]) {
          const reads: number[] = [];
          const reader = createOfflineReader(
            { pages, close() {} },
            {
              async show(n) {
                reads.push(n);
                if (failed) throw Error("private detail");
              },
              cancel() {},
              dispose() {},
            },
          );
          if (cursor) await reader.goTo(cursor);
          reads.length = 0;
          const result = await reader.turn(direction);
          assert.deepEqual(reads, next ? [next] : []);
          if (next) {
            const { chapter, page } = pages[next - 1];
            assert.deepEqual(result, {
              status: failed ? "unavailable" : "shown",
              ordinal: next,
              chapter,
              page,
              skipped: order.indexOf(next),
            });
          } else {
            assert.deepEqual(result, { status: "boundary", skipped: order.length });
            if (cursor) {
              const retry = await reader.retry();
              assert.ok("ordinal" in retry);
              assert.equal(retry.ordinal, cursor);
            }
          }
          reader.close();
        }
      }
  }
});
