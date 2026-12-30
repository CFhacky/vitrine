import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLocalLibrary } from "./local-library.ts";
import { openOfflineBook } from "./offline-book.ts";
import { previewTransfer } from "./transfer.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const newer = Buffer.concat([png, Buffer.from("new")]);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-offline-"));
  const source = join(root, "input"),
    storage = join(root, "managed");
  await mkdir(storage);
  await mkdir(join(source, "ch10"), { recursive: true });
  await mkdir(join(source, "ch2"));
  const writer = await openLocalLibrary(storage, source);
  t.after(async () => {
    writer.close();
    await rm(root, { recursive: true, force: true });
  });
  return { source, storage, writer };
}

test("Offline page turns preserve natural order and gaps without accessing reference files", async (t) => {
  const { source, storage, writer } = await fixture(t);
  await writeFile(join(source, "ch2/2.png"), png);
  await writeFile(join(source, "ch2/10.png"), newer);
  await writeFile(join(source, "ch10/1.png"), png);
  await writer.ingest(["ch10/1.png", "ch2/10.png", "ch2/2.png"], "copy");
  await writer.ingest(["ch2/10.png"], "reference");
  const before = writer.list();
  await rm(source, { recursive: true });
  const book = await openOfflineBook(storage);
  try {
    assert.deepEqual(book.pages, [
      { chapter: 1, page: 1, requiresSource: false },
      { chapter: 1, page: 2, requiresSource: true },
      { chapter: 2, page: 1, requiresSource: false },
    ]);
    assert.deepEqual(await book.read(1), { bytes: png, mime: "image/png" });
    await assert.rejects(book.read(2), /Reconnect/);
    assert.deepEqual((await book.read(3)).bytes, png);
    assert.deepEqual(writer.list(), before);
  } finally {
    book.close();
  }
});

test("Offline snapshots pin revisions, discard cancelled reads and reject overlapping page loads", async (t) => {
  const { source, storage, writer } = await fixture(t);
  const file = "ch2/2.png";
  await writeFile(join(source, file), png);
  await writer.ingest([file], "copy");
  const book = await openOfflineBook(storage);
  try {
    await writeFile(join(source, file), newer);
    await writer.ingest([file], "copy");
    const abort = new AbortController();
    const pending = book.read(1, abort.signal);
    await assert.rejects(book.read(1), /loading/);
    abort.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual((await book.read(1)).bytes, png);
    for (const invalid of [0, -1, 1.5, 2, NaN]) await assert.rejects(book.read(invalid), /Unknown/);
  } finally {
    book.close();
  }
  await assert.rejects(book.read(1), /closed/);
  const fresh = await openOfflineBook(storage);
  try {
    assert.deepEqual((await fresh.read(1)).bytes, newer);
  } finally {
    fresh.close();
  }
});

test("Offline reading exceeds the folder transfer limit and isolates missing objects", async (t) => {
  const { source, storage, writer } = await fixture(t);
  await writeFile(join(source, "1.png"), png);
  await writeFile(join(source, "2.png"), newer);
  await writer.ingest(["1.png", "2.png"], "copy");
  const [first, second] = writer.list();
  // Generate only metadata, sharing the second managed object.
  const fixtureDb = new DatabaseSync(join(storage, "catalog.sqlite"));
  try {
    fixtureDb.exec(`
      WITH RECURSIVE pages(n) AS (VALUES(3) UNION ALL SELECT n+1 FROM pages WHERE n<4100)
      INSERT INTO history(name,digest,mode,bytes,width,height)
        SELECT n || '.png',digest,mode,bytes,width,height FROM pages,history WHERE name='2.png'
    `);
  } finally {
    fixtureDb.close();
  }
  await rm(join(storage, "objects", String(first.digest)));
  const book = await openOfflineBook(storage);
  try {
    assert.equal(book.pages.length, 4100);
    await assert.rejects(book.read(1), {
      message: "Offline page unavailable. Check the managed copy.",
    });
    assert.deepEqual((await book.read(4100)).bytes, newer);
    // Even a valid replacement object at the same revision must not
    // silently change a snapshot's contents.
    const repair = new DatabaseSync(join(storage, "catalog.sqlite"));
    try {
      repair
        .prepare("UPDATE history SET digest=?, bytes=? WHERE revision=?")
        .run(second.digest, second.bytes, first.revision);
    } finally {
      repair.close();
    }
    await assert.rejects(book.read(1), /Page changed/);
  } finally {
    book.close();
  }
});

test("Offline ordinals reject malformed relative catalog names before sorting", async (t) => {
  const { source, storage, writer } = await fixture(t);
  await writeFile(join(source, "ch2/2.png"), png);
  await writer.ingest(["ch2/2.png"], "copy");
  const db = new DatabaseSync(join(storage, "catalog.sqlite"));
  try {
    const rename = db.prepare("UPDATE history SET name=?");
    for (const name of [
      "",
      "ch2/",
      "/2.png",
      "../2.png",
      "ch2/./2.png",
      "ch2//2.png",
      "C:/2.png",
      "ch2\\2.png",
    ]) {
      rename.run(name);
      await assert.rejects(async () => {
        const book = await openOfflineBook(storage);
        book.close();
      }, /Invalid offline catalog entry/);
    }
  } finally {
    db.close();
  }
});

test("Offline reads isolate oversized and non-image objects and use bytes over filename", async (t) => {
  const { source, storage, writer } = await fixture(t);
  // Synthetic catalog rows model a legacy import that bypassed current admission checks.
  await writeFile(join(source, "4.jpg"), png);
  await writer.ingest(["4.jpg"], "copy");
  const huge = Buffer.from(png);
  huge.writeUInt32BE(8001, 16);
  huge.writeUInt32BE(6000, 20);
  const db = new DatabaseSync(join(storage, "catalog.sqlite"));
  try {
    const add = db.prepare(
      "INSERT INTO history(name,digest,mode,bytes,width,height) VALUES(?,?,'copy',?,?,?)",
    );
    for (const [name, bytes, width, height] of [
      ["1.png", huge, 8001, 6000],
      ["2.png", Buffer.from("not a picture"), 1, 1],
      ["3.png", newer, 1, 1],
    ] as const) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      const object = join(storage, "objects", digest);
      await writeFile(object, bytes);
      if (name === "3.png") await truncate(object, 32 * 1024 * 1024 + 1);
      add.run(name, digest, bytes.length, width, height);
    }
  } finally {
    db.close();
  }
  const book = await openOfflineBook(storage);
  try {
    assert.equal(book.pages.length, 4);
    for (const page of [1, 2, 3])
      await assert.rejects(book.read(page), {
        message: "Offline page unavailable. Check the managed copy.",
      });
    assert.deepEqual(await book.read(4), { bytes: png, mime: "image/png" });
  } finally {
    book.close();
  }
});

test("offline reads preserve ordinals around malformed images and wrong catalog dimensions", async (t) => {
  const { source, storage, writer } = await fixture(t);
  // Two 3×2 frames with a loop extension and a local palette in the second.
  const gif = Buffer.from(
    "R0lGODlhAwACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAwACAAAIBgABCBwYEAAh+QQBCgABACwAAAAAAwACAIEAAP8AAAAAAAAAAAAIBgABCBwYEAA7",
    "base64",
  );
  const shifted = Buffer.from(gif);
  shifted.writeUInt16LE(1, shifted.lastIndexOf(0x2c) + 1);
  const brokenLength = Buffer.from(png);
  brokenLength.writeUInt32BE(0xffffffff, 33);
  // A 3×2 PNG carrying EXIF orientation 6 and bytes beyond its IEND.
  const oriented = Buffer.concat([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAGmVYSWZNTQAqAAAACAABARIAAwAAAAEABgAAAAAAANZnS2kAAAAQSURBVHicY/zPAAVMMAYDABMpAQPw2AeEAAAAAElFTkSuQmCC",
      "base64",
    ),
    Buffer.from("tail"),
  ]);
  const files: Record<string, Buffer> = {
    "1.gif": gif,
    "2.gif": shifted,
    "3.gif": gif.subarray(0, -4),
    "4.png": png.subarray(0, 24),
    "5.png": png.subarray(0, -12),
    "6.png": brokenLength,
    "7.png": png,
    "8.png": oriented,
  };
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(source, name), bytes);
  await writer.ingest(Object.keys(files), "copy");
  const db = new DatabaseSync(join(storage, "catalog.sqlite"));
  try {
    db.exec("UPDATE history SET width=2 WHERE name='7.png'");
  } finally {
    db.close();
  }
  const book = await openOfflineBook(storage);
  try {
    assert.equal(book.pages.length, 8);
    assert.deepEqual(await book.read(1), { bytes: gif, mime: "image/gif" });
    for (let i = 2; i <= 7; i++)
      await assert.rejects(book.read(i), {
        message: "Offline page unavailable. Check the managed copy.",
      });
    assert.deepEqual(await book.read(8), { bytes: oriented, mime: "image/png" });
  } finally {
    book.close();
  }
});

test("offline WebP reads reject truncated RIFF data while preserving odd chunk padding", async (t) => {
  const { source, storage, writer } = await fixture(t);
  // A 3×2 VP8X image with a seven-byte ALPH chunk and its padding byte.
  const webp = Buffer.from(
    "524946465e00000057454250565038580a00000010000000020000010000414c50480700000000b4b4b4b4b4b40056503820300000001002009d012a0300020001402625a00274ba01f801f80003c800feef512ffe9a28c298fb937ff7d00b739fbfdb000000",
    "hex",
  );
  const truncated = webp.subarray(0, -5);
  // Even a corrected RIFF size must not mask the truncated VP8 payload.
  const shortChunk = Buffer.from(webp.subarray(0, -6));
  shortChunk.writeUInt32LE(shortChunk.length - 8, 4);
  const complete = Buffer.concat([webp, Buffer.from("tail")]);
  await writeFile(join(source, "1.webp"), truncated);
  await writeFile(join(source, "2.webp"), shortChunk);
  await writeFile(join(source, "3.webp"), complete);
  await writer.ingest(["1.webp", "2.webp", "3.webp"], "copy");
  const book = await openOfflineBook(storage);
  try {
    for (const page of [1, 2])
      await assert.rejects(book.read(page), {
        message: "Offline page unavailable. Check the managed copy.",
      });
    assert.deepEqual(await book.read(3), { bytes: complete, mime: "image/webp" });
  } finally {
    book.close();
  }
});

test("offline JPEG checks distinguish thumbnail endings from complete progressive scans", async (t) => {
  const { source, storage, writer } = await fixture(t);
  // A baseline 3×2 image and the same pixels with progressive scans and
  // EXIF orientation 6. Its display size is 2×3, with no change in area.
  const baseline = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABwQAAICAgMAAAAAAAAAAAAAAAECBAYABQMRov/aAAgBAQAAPwBLUKoVNKbqkSr6RVEZegIHEAPOf//Z",
    "base64",
  );
  const progressive = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/wgALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//aAAgBAQAAAAFL/8QAFRABAQAAAAAAAAAAAAAAAAAABBT/2gAIAQEAAQUCAQkf/8QAGRAAAQUAAAAAAAAAAAAAAAAAAwABJDJS/9oACAEBAAY/AhRQ1wy//8QAFxABAQEBAAAAAAAAAAAAAAAAAREA8P/aAAgBAQABPyERAkdTf//aAAgBAQAAABB//8QAFhABAQEAAAAAAAAAAAAAAAAAAQAR/9oACAEBAAE/EDXTIDCf/9k=",
    "base64",
  );
  // An APP0 JFXX thumbnail contains a complete JPEG of its own.
  const embedded = Buffer.concat([
    baseline.subarray(0, 20),
    Buffer.from([0xff, 0xe0, 0, 8 + baseline.length]),
    Buffer.from("JFXX\0\x10"),
    baseline,
    baseline.subarray(20),
  ]);
  const noScan = baseline.subarray(0, baseline.indexOf(Buffer.from("ffda", "hex")));
  const files = [
    baseline,
    embedded,
    Buffer.concat([progressive, Buffer.from("trailer")]),
    baseline.subarray(0, -1),
    embedded.subarray(0, -2),
    progressive.subarray(0, -5),
    Buffer.concat([noScan, Buffer.from("ffd9", "hex")]),
  ];
  const names = files.map((_, i) => i + ".jpg");
  for (const [i, file] of files.entries()) await writeFile(join(source, names[i]), file);
  await writer.ingest(names, "copy");
  const book = await openOfflineBook(storage);
  try {
    for (const [i, bytes] of files.entries()) {
      if (i < 3) assert.deepEqual(await book.read(i + 1), { bytes, mime: "image/jpeg" });
      else
        await assert.rejects(book.read(i + 1), {
          message: "Offline page unavailable. Check the managed copy.",
        });
    }
  } finally {
    book.close();
  }
});

test("Offline catalog open errors do not reveal the private directory", async (t) => {
  const { storage } = await fixture(t);
  await assert.rejects(openOfflineBook(join(storage, "private-title")), {
    message: "Offline catalog unavailable. Check the managed library.",
  });
});

test("offline startup hides path validation errors without a path property", async () => {
  await assert.rejects(openOfflineBook("private-title\0offline"), {
    message: "Offline catalog unavailable. Check the managed library.",
  });
});

test("failed native open and listing keep SQLite details private and close both handles", async (t) => {
  const { storage, source, writer } = await fixture(t);
  await writeFile(join(source, "1.png"), png);
  await writer.ingest(["1.png"], "copy");
  const sql = new DatabaseSync(join(storage, "catalog.sqlite"));
  const closed: DatabaseSync[] = [];
  const close = DatabaseSync.prototype.close;
  const hook = t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    close.call(this);
    closed.push(this);
  });
  const unavailable = { message: "Offline catalog unavailable. Check the managed library." };
  try {
    // A broken view includes the missing table's name in SQLite's error.
    sql.exec(`ALTER TABLE source_binding RENAME TO saved_binding;
      CREATE VIEW source_binding AS SELECT * FROM "missing/private-title"`);
    await assert.rejects(openOfflineBook(storage), unavailable);
    sql.exec("DROP VIEW source_binding; ALTER TABLE saved_binding RENAME TO source_binding");

    // Reading an out-of-range SQLite integer fails after opening the catalog.
    sql.exec("UPDATE history SET revision=9223372036854775807");
    await assert.rejects(openOfflineBook(storage), unavailable);
    sql.exec("UPDATE history SET revision=1");
    assert.equal(closed.length, 2);
    assert.ok(closed.every((handle) => !handle.isOpen));
  } finally {
    hook.mock.restore();
    sql.close();
  }
  const retry = await openOfflineBook(storage);
  try {
    assert.deepEqual((await retry.read(1)).bytes, png);
  } finally {
    retry.close();
  }
});

test("a pinned book never substitutes a changed object or falls back to an aliased source", async (t) => {
  const { source, storage, writer } = await fixture(t);
  // Both slots have the same digest. Only one is managed.
  await writeFile(join(source, "1.png"), newer);
  await writeFile(join(source, "2.png"), newer);
  await writer.ingest(["1.png"], "copy");
  await writer.ingest(["2.png"], "reference");
  const before = writer.list();
  const object = join(storage, "objects", String(before[0].digest));
  const book = await openOfflineBook(storage);
  try {
    const changed = Buffer.concat([png, Buffer.from("old")]);
    assert.equal(newer.length, changed.length);
    await writeFile(object, changed);
    await assert.rejects(book.read(1), {
      message: "Offline page unavailable. Check the managed copy.",
    });
    await assert.rejects(previewTransfer(writer, "Study"), /changed or damaged/i);
    await writeFile(object, newer);
    // A junction back to the same files must not count as reconnection.
    await rename(source, source + "-moved");
    await symlink(source + "-moved", source, "junction");
    await assert.rejects(previewTransfer(writer, "Study"), /source volume changed/i);
    assert.deepEqual((await book.read(1)).bytes, newer);
    await assert.rejects(book.read(2), /Reconnect/);
    await unlink(source);
    await rename(source + "-moved", source);
    assert.ok((await previewTransfer(writer, "Study")).size > 0);
    await assert.rejects(book.read(2), /Reconnect/);
    assert.deepEqual(writer.list(), before);
  } finally {
    book.close();
  }
});

test("a replacement directory with identical bytes cannot retarget a pinned book", async (t) => {
  const { source, storage, writer } = await fixture(t);
  await writeFile(join(source, "1.png"), png);
  await writer.ingest(["1.png"], "copy");
  const objects = join(storage, "objects");
  const book = await openOfflineBook(storage);
  try {
    await rename(objects, objects + "-moved");
    await mkdir(objects);
    await writeFile(join(objects, String(writer.list()[0].digest)), png);
    await assert.rejects(book.read(1), {
      message: "Offline page unavailable. Check the managed copy.",
    });
    await rm(objects, { recursive: true });
    await rename(objects + "-moved", objects);
    assert.deepEqual((await book.read(1)).bytes, png);
  } finally {
    book.close();
  }
});

test("an aborted offline turn stops after the first native chunk and can retry", (t) =>
  checkStoppedRead(t, "abort"));
test("closing an offline book stops after the first native chunk and releases the handle", (t) =>
  checkStoppedRead(t, "close"));

async function checkStoppedRead(t: TestContext, action: "abort" | "close") {
  const { source, storage, writer } = await fixture(t);
  const path = join(source, "1.png");
  const padded = Buffer.concat([png, Buffer.alloc(256 * 1024)]);
  await writeFile(path, padded);
  await writer.ingest(["1.png"], "copy");
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const read = prototype.read;
  const cancel = new AbortController();
  const handles: FileHandle[] = [];
  const book = await openOfflineBook(storage);
  try {
    const hook = t.mock.method(
      prototype,
      "read",
      async function (this: FileHandle, ...args: unknown[]) {
        const result = await Reflect.apply(read, this, args);
        handles.push(this);
        if (action === "close") book.close();
        else cancel.abort();
        return result;
      },
    );
    await assert.rejects(
      book.read(1, cancel.signal),
      action === "close" ? { message: "Offline book closed." } : { name: "AbortError" },
    );
    hook.mock.restore();
    assert.equal(handles.length, 1);
    assert.equal(handles[0].fd, -1);
    if (action === "close") await assert.rejects(book.read(1), /closed/);
    else assert.deepEqual((await book.read(1)).bytes, padded);
  } finally {
    book.close();
  }
}

test("native reads and legacy binding refuse truncated fields before using a valid filename", async (t) => {
  const { source, storage, writer } = await fixture(t);
  const name = "ch2/2.png";
  await writeFile(join(source, name), png);
  await writer.ingest([name], "reference");
  const db = new DatabaseSync(join(storage, "catalog.sqlite"));
  try {
    db.exec("CREATE TEMP TABLE original AS SELECT * FROM history");
    for (const field of ["name", "digest", "mode"]) {
      db.exec(`UPDATE history SET ${field}=${field}||char(0)||'private-alias'`);
      await assert.rejects(writer.read(1), /invalid catalog entry|unknown image/i);
      assert.throws(() => writer.list(), /invalid offline catalog entry/i);
      await assert.rejects(openOfflineBook(storage), /invalid offline catalog entry/i);
      db.exec("DELETE FROM history; INSERT INTO history SELECT * FROM original");
    }
    assert.deepEqual(await writer.read(1), png);
    db.exec("UPDATE history SET name=name||char(0)||'alias'; DROP TABLE source_binding; PRAGMA user_version=1");
    await assert.rejects(async () => {
      const reopened = await openLocalLibrary(storage, source);
      reopened.close();
    }, /v1 source/i);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
  } finally {
    db.close();
  }
});
