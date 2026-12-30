import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { decodeBackup, encodeBackup, verifyTransferBackup } from "../lib/backup.ts";
import { openLocalLibrary, verifyRecoverySnapshot } from "./local-library.ts";
import { previewTransfer } from "./transfer.ts";

// Equal dimensions and length, distinct pixels.
const first = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);
const second = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  "base64",
);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-transfer-"));
  const source = join(root, "source");
  const output = join(root, "library");
  await mkdir(source);
  await mkdir(output);
  const db = await openLocalLibrary(output, source);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await writeFile(join(source, "2.png"), first);
  await writeFile(join(source, "10.png"), second);
  await db.ingest(["2.png", "10.png"], "copy");
  return { db, source, output, root };
}

async function images(file: Blob) {
  const { pages } = await decodeBackup(file);
  return Promise.all(
    pages.map(async (page) => [page.notes, Buffer.from(await page.blob.arrayBuffer())]),
  );
}

test("a queued commit between reads cannot mix two native snapshots", async (t) => {
  const { db, source, output } = await fixture(t);
  await writeFile(join(source, "10.png"), first);
  await writeFile(join(source, "3.png"), second);
  const job = await db.queueCopy(["10.png", "3.png"]);
  const worker = await openLocalLibrary(output, source);
  try {
    let reads = 0;
    const snapshot = await previewTransfer(
      {
        ...db,
        async read(revision) {
          const bytes = await db.read(revision);
          if (++reads === 1) assert.equal(await worker.resumeCopy(job), 2);
          return bytes;
        },
      },
      "Shelf",
    );
    assert.deepEqual(await images(snapshot), [
      ["Shelf/2.png", first],
      ["Shelf/10.png", second],
    ]);
    assert.deepEqual(await images(await previewTransfer(db, "Shelf")), [
      ["Shelf/2.png", first],
      ["Shelf/3.png", second],
      ["Shelf/10.png", first],
    ]);
    assert.deepEqual(db.pendingCopies(), []);
  } finally {
    worker.close();
  }
});

test("repointing a listed revision to another valid object invalidates the transfer", async (t) => {
  const { db, output } = await fixture(t);
  const writer = new DatabaseSync(join(output, "catalog.sqlite"));
  try {
    const [ten, two] = db.list();
    await assert.rejects(
      previewTransfer(
        {
          ...db,
          async read(revision) {
            if (revision === ten.revision)
              writer
                .prepare("UPDATE history SET digest=? WHERE revision=?")
                .run(two.digest, revision);
            return db.read(revision);
          },
        },
        "Shelf",
      ),
      /catalog changed/i,
    );
  } finally {
    writer.close();
  }
});

test("cancellation before listing and after the first read leaves queued work pending", async (t) => {
  const { db } = await fixture(t);
  const job = await db.queueCopy(["2.png"]);
  const controller = new AbortController();
  let lists = 0,
    reads = 0;
  const catalog = {
    ...db,
    list() {
      lists++;
      return db.list();
    },
    async read(revision: number) {
      reads++;
      const bytes = await db.read(revision);
      controller.abort();
      return bytes;
    },
  };
  await assert.rejects(previewTransfer(catalog, "Shelf", AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(lists, 0);
  await assert.rejects(previewTransfer(catalog, "Shelf", controller.signal), {
    name: "AbortError",
  });
  assert.equal(reads, 1);
  assert.ok(db.hasPendingCopy(job));
});

for (const phase of ["encoding", "verification"]) {
  test("abort during " + phase + " stops subsequent backup reads", async (t) => {
    const { db } = await fixture(t);
    const controller = new AbortController();
    const read = Blob.prototype.arrayBuffer;
    let images = 0,
      afterAbort = 0;
    const hook = t.mock.method(Blob.prototype, "arrayBuffer", async function (this: Blob) {
      if (controller.signal.aborted) afterAbort++;
      const bytes = await read.call(this);
      // Two image hashes prepare the folder. The next one encodes the first
      // part. Verification starts by reading the four-byte manifest length.
      if (phase === "encoding" ? this.type === "image/png" && ++images === 3 : this.size === 4)
        controller.abort();
      return bytes;
    });
    await assert.rejects(previewTransfer(db, "Shelf", controller.signal), { name: "AbortError" });
    hook.mock.restore();
    assert.equal(afterAbort, 0);
    assert.equal((await decodeBackup(await previewTransfer(db, "Shelf"))).pages.length, 2);
  });
}

const mib = 1024 * 1024;
function row(name: string, bytes = 1) {
  return { name, bytes, revision: 1, digest: "a".repeat(64) };
}
const fullBatch = Array.from({ length: 8 }, (_, i) => row(i + ".png", 32 * mib));

for (const [label, rows, expected] of [
  ["entry count", Array.from({ length: 4097 }, (_, i) => row(i + ".png")), /4,096/],
  ["batch size", [...fullBatch, row("last.png")], /256 MiB/],
  ["single page", [row("ok.png"), row("oversized.png", 32 * mib + 1)], /32 MiB/],
  ["negative size", [...fullBatch, row("last.png"), row("offset.png", -1)], /32 MiB/],
  ["fractional size", [row("ok.png"), row("invalid.png", 0.5)], /32 MiB/],
  ["metadata alias", [...fullBatch, row("ComicInfo.xml")], /supported images/i],
  ["invalid path", [row("ok.png"), row("../bad.png")], /folder structure/],
  ["case collision", [row("Cover.png"), row("cover.PNG")], /duplicate path/i],
  ["Unicode collision", [row("é.png"), row("e\u0301.png")], /duplicate path/i],
  ["invalid Unicode", [row("ok.png"), row("bad\ud800.png")], /supported images/i],
] as const) {
  test("transfer refuses " + label + " before reading any page", async () => {
    let reads = 0;
    const catalog = {
      list: () => [...rows],
      async read(): Promise<never> {
        reads++;
        throw Error("Unexpected image read");
      },
    };
    await assert.rejects(previewTransfer(catalog, "Shelf"), expected);
    assert.equal(reads, 0);
  });
}

test("the exact 256 MiB transfer boundary reaches the first read with a bounded inventory", async () => {
  let requested: number | undefined;
  let reads = 0;
  const catalog = {
    list(limit?: number) {
      requested = limit;
      return fullBatch;
    },
    async read(): Promise<never> {
      reads++;
      throw Error("Private path /fixture/hidden-title.png");
    },
  };
  await assert.rejects(previewTransfer(catalog, "Shelf"), {
    message: "Could not read the selected file. Check access and select it again.",
  });
  assert.equal(reads, 1);
  assert.equal(requested, 4097);
});

for (const mode of ["copy", "reference"] as const) {
  test("cancel " + mode + " transfer between native chunks and on the last read", async (t) => {
    const { db, source } = await fixture(t);
    const path = join(source, "2.png");
    // Pad the first page beyond one native read without a large fixture.
    const padded = Buffer.concat([first, Buffer.alloc(256 * 1024)]);
    await writeFile(path, padded);
    await db.ingest(["2.png"], mode);
    const revision = Number(db.list().find((row) => row.name === "2.png")!.revision);
    const probe = await open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const read = prototype.read;
    let cancel = new AbortController();
    const handles: FileHandle[] = [];
    let stopAt = 1;
    const hook = t.mock.method(
      prototype,
      "read",
      async function (this: FileHandle, ...args: unknown[]) {
        const result = await Reflect.apply(read, this, args);
        handles.push(this);
        if (handles.length === stopAt) cancel.abort();
        return result;
      },
    );
    await assert.rejects(previewTransfer(db, "Shelf", cancel.signal), { name: "AbortError" });
    assert.equal(handles.length, 1);
    assert.equal(handles[0].fd, -1);

    handles.length = 0;
    cancel = new AbortController();
    stopAt = 2;
    await assert.rejects(db.read(revision, cancel.signal), { name: "AbortError" });
    assert.equal(handles.length, 2);
    assert.equal(handles[0].fd, -1);
    hook.mock.restore();
    assert.deepEqual(await db.read(revision), padded);
  });
}

for (const mode of ["copy", "reference"] as const) {
  test("a " + mode + " root swapped during the last read invalidates the transfer", async (t) => {
    const { db, source, output } = await fixture(t);
    if (mode === "reference") await db.ingest(["2.png", "10.png"], mode);
    const root = mode === "copy" ? join(output, "objects") : source;
    const probe = await open(join(source, "2.png"), "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const read = prototype.read;
    let reads = 0;
    const hook = t.mock.method(
      prototype,
      "read",
      async function (this: FileHandle, ...args: unknown[]) {
        const result = await Reflect.apply(read, this, args);
        // The open handle still has the exact original bytes. Its metadata
        // alone cannot tell whether the selected directory disappeared.
        if (++reads === 2) {
          await rename(root, root + "-removed");
          await mkdir(root);
        }
        return result;
      },
    );
    await assert.rejects(
      previewTransfer(db, "Shelf"),
      /(?:source volume|object directory) changed/i,
    );
    assert.equal(reads, 2);
    hook.mock.restore();
    await rm(root, { recursive: true });
    await rename(root + "-removed", root);
    assert.deepEqual(await images(await previewTransfer(db, "Shelf")), [
      ["Shelf/2.png", first],
      ["Shelf/10.png", second],
    ]);
  });
}

test("same-size changes to an unread reference never enter the snapshot", async (t) => {
  const { db, source } = await fixture(t);
  await db.ingest(["2.png", "10.png"], "reference");
  let reads = 0;
  await assert.rejects(
    previewTransfer(
      {
        ...db,
        async read(revision, signal) {
          const bytes = await db.read(revision, signal);
          if (++reads === 1) await writeFile(join(source, "10.png"), first);
          return bytes;
        },
      },
      "Shelf",
    ),
    /changed or damaged/i,
  );
  assert.equal(reads, 1);
  assert.equal(db.list().length, 2);
  await writeFile(join(source, "10.png"), second);
  assert.deepEqual(await images(await previewTransfer(db, "Shelf")), [
    ["Shelf/2.png", first],
    ["Shelf/10.png", second],
  ]);
});

test("a sliced native buffer transfers only the selected image bytes", async () => {
  const buffer = Buffer.concat([second, first, second]);
  const page = {
    ...row("image.png", first.length),
    digest: createHash("sha256").update(first).digest("hex"),
  };
  const catalog = {
    list: () => [page],
    async read() {
      return buffer.subarray(second.length, second.length + first.length);
    },
  };
  assert.deepEqual(await images(await previewTransfer(catalog, "Shelf")), [
    ["Shelf/image.png", first],
  ]);
});

test("transfer verification checks order, source digests and actual payload bytes", async (t) => {
  const { db } = await fixture(t);
  const full = await previewTransfer(db, "Shelf");
  const copy = await decodeBackup(full);
  const expected = copy.pages.map(({ notes, sourceDigest }) => ({ notes, sourceDigest }));
  await verifyTransferBackup(full, expected);
  await assert.rejects(verifyTransferBackup(full, expected.slice().reverse()), /Incomplete/);
  await assert.rejects(
    verifyTransferBackup(full, [expected[0], { ...expected[1], sourceDigest: expected[0].sourceDigest }]),
    /Incomplete/,
  );
  await assert.rejects(verifyTransferBackup(full, expected.slice(1)), /Incomplete/);
  const damaged = new Uint8Array(await full.arrayBuffer());
  damaged[damaged.length - 1] ^= 1;
  await assert.rejects(verifyTransferBackup(new Blob([damaged]), expected), /damaged/);
  copy.pages[1].order = 0;
  await assert.rejects(verifyTransferBackup(await encodeBackup(copy), expected), /Incomplete/);
  copy.pages[1].order = 1;
  copy.pages[1].sourceDigest = expected[0].sourceDigest;
  await assert.rejects(verifyTransferBackup(await encodeBackup(copy), copy.pages), /Incomplete/);
});

test("transfer verification distinguishes identical images by their source paths", async (t) => {
  const { db, source } = await fixture(t);
  await writeFile(join(source, "10.png"), first);
  await db.ingest(["10.png"], "copy");
  const full = await previewTransfer(db, "Shelf");
  const rows = db.list();
  const expected = ["2.png", "10.png"].map((name) => ({
    notes: "Shelf/" + name,
    sourceDigest: String(rows.find((row) => row.name === name)!.digest),
  }));
  assert.equal(expected[0].sourceDigest, expected[1].sourceDigest);
  await verifyTransferBackup(full, expected);
  const copy = await decodeBackup(full);
  assert.deepEqual(
    copy.pages.map((page) => page.notes),
    expected.map((row) => row.notes),
  );
  // A valid manifest and contiguous order do not prove that the original
  // filenames stayed in the same positions when both images are identical.
  copy.pages.reverse().forEach((page, i) => {
    page.order = i;
  });
  await assert.rejects(verifyTransferBackup(await encodeBackup(copy), expected), /Incomplete/);
});

test("a catalog image named ComicInfo.xml cannot silently disappear from a transfer", async (t) => {
  const { db, source } = await fixture(t);
  await writeFile(join(source, "ComicInfo.xml"), first);
  await db.ingest(["ComicInfo.xml"], "copy");
  const rows = db.list();
  assert.equal(rows.length, 3);
  const read = t.mock.method(db, "read");
  await assert.rejects(previewTransfer(db, "Shelf"), /supported images/i);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(db.list(), rows);
});

test("a transfer position follows its revision across reordering and identical pixels", async (t) => {
  const { db, source, output } = await fixture(t);
  const { openResumableBook } = await import("./offline-resume.ts");
  const { TRANSFER_POSITION_KEY } = await import("../lib/backup-preferences.ts");
  const book = await openResumableBook(output);
  t.after(() => book.close());
  assert.equal(book.transferPosition(), null);
  await book.read(2);
  book.remember(2);
  const position = book.transferPosition();
  assert.ok(position);
  // Insert an identical page ahead of 10.png after saving progress.
  await writeFile(join(source, "1.png"), second);
  await db.ingest(["1.png"], "copy");
  const ordinary = await decodeBackup(await previewTransfer(db, "Trial"));
  assert.deepEqual(ordinary.preferences, {});
  const file = await previewTransfer(db, "Trial", undefined, position);
  const restored = await decodeBackup(file);
  const { pages, preferences } = restored;
  assert.deepEqual(Object.keys(preferences), [TRANSFER_POSITION_KEY]);
  const raw = preferences[TRANSFER_POSITION_KEY]!;
  const saved = JSON.parse(raw);
  const target = pages[2];
  assert.equal(target.notes, "Trial/10.png");
  assert.equal(target.sourceDigest, pages[0].sourceDigest);
  assert.deepEqual(saved.history, [target.id]);
  assert.deepEqual(saved.seen, [target.id]);
  assert.deepEqual(Object.values(saved.page), [target.id]);
  await assert.rejects(verifyTransferBackup(file, pages), /Incomplete desktop transfer/);
  const chapter = Object.keys(saved.page)[0];
  preferences[TRANSFER_POSITION_KEY] = JSON.stringify({
    ...saved, page: { [chapter + "-wrong"]: target.id },
  });
  await assert.rejects(encodeBackup(restored), /transfer position/i);

  await writeFile(join(source, "10.png"), first);
  await db.ingest(["10.png"], "copy");
  assert.equal(book.transferPosition(), null);
  await assert.rejects(previewTransfer(db, "Trial", undefined, position), /Saved page changed/);
});

test("a recovered chapter transfers before a later chapter committed between reads", async (t) => {
  const { db, source, root } = await fixture(t);
  const chapter = ["Chapter 2/10.png", "Chapter 2/2.png"];
  await mkdir(join(source, "Chapter 2"));
  await writeFile(join(source, chapter[0]), first);
  await writeFile(join(source, chapter[1]), second);
  const job = await db.queueCopy(chapter);
  const stop = new AbortController();
  await assert.rejects(
    db.resumeCopy(job, stop.signal, () => stop.abort()),
    { name: "AbortError" },
  );

  const backup = await db.snapshot(root);
  const working = join(root, "working");
  const expected = { revisions: 2, references: 0, queued: 2, objects: 2 };
  const verify = (dir: string) => verifyRecoverySnapshot(dir, backup.catalogDigest);
  await rename(source, source + "-away");
  assert.deepEqual(await verify(backup.directory), expected);
  await cp(backup.directory, working, { recursive: true });
  assert.deepEqual(await verify(working), expected);
  await rename(source + "-away", source);

  const restored = await openLocalLibrary(working, source, "resume");
  try {
    assert.equal(await restored.resumeCopy(job), 2);
    assert.deepEqual(restored.pendingCopies(), []);
    await mkdir(join(source, "Chapter 3"));
    const extra = "Chapter 3/1.png";
    await writeFile(join(source, extra), first);
    const peer = await openLocalLibrary(working, source, "resume");
    try {
      let reads = 0;
      const file = await previewTransfer(
        {
          ...restored,
          async read(revision) {
            const bytes = await restored.read(revision);
            if (++reads === 1) {
              const late = await peer.queueCopy([extra]);
              assert.equal(await peer.resumeCopy(late), 1);
            }
            return bytes;
          },
        },
        "Shelf",
      );
      const committed = [
        ["Shelf/2.png", first],
        ["Shelf/10.png", second],
        ["Shelf/Chapter 2/2.png", second],
        ["Shelf/Chapter 2/10.png", first],
      ];
      assert.deepEqual(await images(file), committed);
      assert.deepEqual(await images(await previewTransfer(restored, "Shelf")), [
        ...committed,
        ["Shelf/" + extra, first],
      ]);
    } finally {
      peer.close();
    }
  } finally {
    restored.close();
  }
  assert.ok(db.hasPendingCopy(job));
  assert.equal(db.list().length, 2);
  assert.deepEqual(await verify(backup.directory), expected);
});
