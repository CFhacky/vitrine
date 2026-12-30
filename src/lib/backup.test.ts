import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detachStoredBlobs } from "./page-digest.ts";
import { collectPdfOriginals } from "./pdf-retention.ts";
import {
  encodeBackup,
  decodeBackup,
  inspectBackup,
  verifyTransferBackup,
  type CabinetCopy,
  type BackupProgress,
} from "./backup.ts";

const metadata = {
  title: "Joined",
  tags: [],
  shelfId: "unsorted",
  artist: "",
  notes: "",
  sourcePage: "",
  imageUrl: "",
  host: "",
  width: 1,
  height: 1,
  mime: "image/png",
};
const source: CabinetCopy = {
  shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
  pages: [
    {
      ...metadata,
      id: "j",
      savedAt: 0,
      order: 0,
      bytes: 6,
      blob: new Blob(["joined"]),
      originals: [
        { ...metadata, id: "old", savedAt: 0, order: 0, bytes: 8, blob: new Blob(["original"]) },
      ],
    },
  ],
  journal: {
    jobs: [
      {
        url: "https://example.org/chapter/",
        shelfId: "unsorted",
        label: "Chapter 1",
        state: "incomplete",
        reason: "1 missing",
        expected: ["one", "two"],
        missing: ["two"],
      },
    ],
    quarantine: [
      {
        id: "held",
        reason: "credit",
        rowKey: "unsorted\n1",
        input: { ...metadata, blob: new Blob(["review"]) },
      },
    ],
  },
  preferences: { "vitrine-theme": "midnight" },
};

test("roundtrip includes originals, quarantine, and preferences", async () => {
  const copy = await decodeBackup(await encodeBackup(source));
  assert.equal(await copy.pages[0].blob.text(), "joined");
  assert.equal(await copy.pages[0].originals?.[0].blob.text(), "original");
  assert.equal(await copy.journal.quarantine[0].input.blob.text(), "review");
  assert.deepEqual(copy.preferences, source.preferences);
});
test("reject corrupt index, corrupt payload, truncation and trailing data", async () => {
  const f = await encodeBackup(source);
  for (const damage of [
    new Blob([f.slice(0, 70), "!", f.slice(71)]),
    new Blob([f.slice(0, -1), "!"]),
    f.slice(0, -1),
    new Blob([f, "!"]),
  ])
    await assert.rejects(decodeBackup(damage), /Invalid/);
});

test("incremental copy references unchanged bytes by digest across originals and held pages", async () => {
  const original = new Blob([new Uint8Array(50000)], { type: "image/png" });
  const first = structuredClone(source);
  first.pages[0].blob = original;
  const full = await encodeBackup(first);
  const next = structuredClone(first);
  next.pages[0].title = "Edited after backup";
  next.preferences["vitrine-theme"] = "mono";
  next.pages[0].blob = new Blob(["changed"]);
  next.pages[0].originals![0].blob = original.slice(0, original.size, "application/octet-stream");
  next.journal.quarantine[0].input.blob = original;
  const delta = await encodeBackup(next, full);
  assert.ok(delta.size < full.size / 5);
  const restored = await decodeBackup(delta, full);
  assert.equal(restored.pages[0].title, "Edited after backup");
  assert.equal(restored.preferences["vitrine-theme"], "mono");
  assert.equal(await restored.pages[0].blob.text(), "changed");
  assert.equal(restored.pages[0].originals![0].blob.type, "application/octet-stream");
  assert.deepEqual(
    await restored.pages[0].originals![0].blob.arrayBuffer(),
    await original.arrayBuffer(),
  );
  assert.deepEqual(
    await restored.journal.quarantine[0].input.blob.arrayBuffer(),
    await original.arrayBuffer(),
  );
});

test("reject missing, different or corrupt base, chained deltas and corrupt payload", async () => {
  const full = await encodeBackup(source);
  const next = structuredClone(source);
  next.pages[0].blob = new Blob(["new bytes"]);
  const delta = await encodeBackup(next, full);
  const other = await encodeBackup({ ...source, preferences: {} });
  await assert.rejects(decodeBackup(delta), /Invalid/);
  await assert.rejects(decodeBackup(delta, other), /different full/);
  await assert.rejects(decodeBackup(delta, full.slice(0, -1)), /Invalid/);
  await assert.rejects(decodeBackup(delta, delta), /Invalid/);
  await assert.rejects(encodeBackup(next, delta), /Invalid/);
  await assert.rejects(decodeBackup(new Blob([delta.slice(0, -1), "!"]), full), /Invalid/);
  await assert.rejects(decodeBackup(new Blob([delta, "!"]), full), /Invalid/);
});

test("each incremental file restores independently, including an empty snapshot", async () => {
  const full = await encodeBackup(source);
  const empty = { ...source, pages: [], journal: { jobs: [], quarantine: [] } };
  const delta = await encodeBackup(empty, full);
  assert.deepEqual(await decodeBackup(delta, full), empty);
  const current = await encodeBackup(source, full);
  assert.equal((await decodeBackup(current, full)).pages.length, 1);
});

// Simulate a different writer producing a validly checksummed file. No payload
// damage is involved in these tests, only changes to the manifest records.
async function rewrite(copy: Blob, change: (data: CabinetCopy) => void) {
  const size = new DataView(await copy.slice(0, 4).arrayBuffer()).getUint32(0);
  const manifest = JSON.parse(await copy.slice(68, 68 + size).text());
  const data = JSON.parse(manifest.json);
  change(data);
  manifest.json = JSON.stringify(data);
  return archive(Buffer.from(JSON.stringify(manifest)), copy.slice(68 + size));
}

function archive(index: Buffer<ArrayBuffer>, payload = new Blob()) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(index.length);
  return new Blob([length, createHash("sha256").update(index).digest("hex"), index, payload]);
}

test("malformed backup JSON does not print private text from either parser", async () => {
  const title = "Private café?title=#1";
  const error = { message: "Invalid, damaged or unsupported Vitrine backup." };
  const damaged = archive(
    Buffer.from(JSON.stringify({ format: "vitrine-1", images: [], json: title })),
  );
  await assert.rejects(decodeBackup(archive(Buffer.from(title))), error);
  await assert.rejects(decodeBackup(damaged), error);
  await assert.rejects(encodeBackup(source, damaged), error);
});

test("invalid UTF-8 cannot silently change notebook text even under a valid index checksum", async () => {
  const preferences = {
    "vitrine-notebook-v1": JSON.stringify([
      { id: "1", series: "Café", chapter: "1", page: 1, text: "Note", tags: [], changed: "today" },
    ]),
  };
  const json = JSON.stringify({
    shelves: source.shelves,
    pages: [],
    journal: { jobs: [], quarantine: [] },
    preferences,
  });
  const index = Buffer.from(JSON.stringify({ format: "vitrine-1", images: [], json }));
  assert.deepEqual((await decodeBackup(archive(index))).preferences, preferences);
  index[index.indexOf("é")] = 0xff;
  await assert.rejects(decodeBackup(archive(index)), /Invalid/);
});

test("metadata-only verification honours cancellation requested after the final progress callback", async () => {
  const copy = { ...source, pages: [], journal: { jobs: [], quarantine: [] } };
  const file = await encodeBackup(copy);
  const controller = new AbortController();
  const operation = inspectBackup(file, undefined, {
    signal: controller.signal,
    onProgress(event) {
      assert.deepEqual(event, { phase: "verify", completed: 0, total: 0 });
      queueMicrotask(() => controller.abort());
    },
  });
  await assert.rejects(operation, { name: "AbortError" });
  assert.deepEqual(await decodeBackup(file), copy);
});

test("duplicate JSON names cannot hide earlier metadata in a checksummed archive", async () => {
  const json = JSON.stringify({
    shelves: source.shelves,
    pages: [],
    journal: { jobs: [], quarantine: [] },
    preferences: { "vitrine-theme": "mono" },
  });
  const outer = JSON.stringify({ format: "vitrine-1", images: [], json });
  const inner = json.replace('"mono"', '"mono", "vitrine-\\u0074heme": null');
  for (const text of [
    outer.replace('"json":', '"json": "private", "json":'),
    JSON.stringify({ format: "vitrine-1", images: [], json: inner }),
  ]) {
    await assert.rejects(decodeBackup(archive(Buffer.from(text))), {
      message: "Invalid, damaged or unsupported Vitrine backup.",
    });
  }
});

test("full and delta restore reject payloads lost through missing or repeated part references", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const change of [
    (copy: CabinetCopy) => delete copy.pages[0].originals,
    (copy: CabinetCopy) => Object.assign(copy.pages[0], { blob: { imagePart: 2 } }),
  ]) {
    const invalid = await rewrite(full, change);
    await assert.rejects(decodeBackup(invalid), /Invalid/);
    await assert.rejects(encodeBackup(source, invalid), /Invalid/);
    await assert.rejects(decodeBackup(await rewrite(delta, change), full), /Invalid/);
  }
});

test("each repeated image gets a distinct part across editions, originals, PDF and history", async () => {
  const copy = structuredClone(source);
  const page = copy.pages[0];
  const original = page.originals![0];
  const pdf = "%PDF-1.7";
  page.pdfSource = {
    name: "reference.pdf",
    digest: createHash("sha256").update(pdf).digest("hex"),
    blob: new Blob([pdf], { type: "application/pdf" }),
  };
  page.imageRevision = "repair";
  page.imageHistory = [
    { revision: "empty", width: 1, height: 1, bytes: 0, mime: "image/png", emptyType: "image/png" },
    { revision: "repair", width: 1, height: 1, bytes: 6, mime: "image/png", blob: new Blob(["before"]) },
  ];
  Object.assign(page, { extension: { label: "future metadata" } });
  const repeat = [
    (data: CabinetCopy) => {
      const edition = { ...data.pages[0], id: "edition", order: 1 };
      delete edition.originals;
      delete edition.pdfSource;
      delete edition.imageRevision;
      delete edition.imageHistory;
      data.pages.push(edition);
    },
    (data: CabinetCopy) => {
      const old = data.pages[0].originals![0];
      old.originals = [{ ...old, id: "nested" }];
    },
    (data: CabinetCopy) => {
      data.pages[0].originals![0].pdfSource = data.pages[0].pdfSource;
    },
    (data: CabinetCopy) => {
      const old = data.pages[0].originals![0];
      old.imageRevision = data.pages[0].imageRevision;
      old.imageHistory = data.pages[0].imageHistory;
    },
  ];
  const initial = await encodeBackup(copy);
  const update = await encodeBackup(copy, initial);
  for (const [file, base] of [[initial, undefined], [update, initial]] as const) {
    // A checksummed manifest that reuses the existing part IDs is malformed.
    for (const duplicate of repeat)
      await assert.rejects(decodeBackup(await rewrite(file, duplicate), base), /Invalid/);
  }

  // The v1 writer gives every occurrence its own slot even for the same
  // immutable Blob. Deltas may still reuse the bytes from the full file.
  for (const duplicate of repeat) duplicate(copy);
  assert.equal(original.originals![0].blob, original.blob);
  const full = await encodeBackup(copy);
  const delta = await encodeBackup(copy, initial);
  for (const [file, base] of [[full, undefined], [delta, initial]] as const) {
    const restored = await decodeBackup(file, base);
    assert.equal(await restored.pages[1].blob.text(), "joined");
    const old = restored.pages[0].originals![0];
    assert.equal(await old.pdfSource!.blob.text(), pdf);
    assert.equal(await old.imageHistory![1].blob!.text(), "before");
    assert.equal(await old.originals![0].blob.text(), "original");
    assert.deepEqual(Reflect.get(restored.pages[1], "extension"), { label: "future metadata" });
  }
});

test("a binary part cannot disappear into unrelated metadata even when referenced once", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const move of [
    (copy: CabinetCopy) => {
      const page = copy.pages[0];
      Object.assign(page, { extension: { preview: page.originals![0].blob } });
      delete page.originals;
    },
    (copy: CabinetCopy) => {
      const held = copy.journal.quarantine.pop()!;
      Object.assign(copy.pages[0], { extension: { preview: held.input.blob } });
    },
  ]) {
    const invalid = await rewrite(full, move);
    await assert.rejects(decodeBackup(invalid), /Invalid/);
    await assert.rejects(encodeBackup(source, invalid), /Invalid/);
    await assert.rejects(decodeBackup(await rewrite(delta, move), full), /Invalid/);
    const copy = structuredClone(source);
    move(copy);
    await assert.rejects(encodeBackup(copy), /Invalid/);
  }
});

test("a second nested reference cannot alias an otherwise complete part inventory", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const [file, base] of [
    [full, undefined],
    [delta, full],
  ] as const) {
    // All three legitimate references still exist. A presence check alone
    // would allow a fourth reference to reuse the held image.
    const extra = await rewrite(file, (copy) => {
      Object.assign(copy.pages[0], { extension: { thumbnail: { imagePart: 2 } } });
    });
    const error = { message: "Invalid, damaged or unsupported Vitrine backup." };
    await assert.rejects(inspectBackup(extra, base), error);
    if (!base) {
      await assert.rejects(encodeBackup(source, extra), error);
      await assert.rejects(verifyTransferBackup(extra, []), error);
    }
  }
});

test("a null part descriptor fails index validation before reading the base or payload", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const [file, base] of [
    [full, undefined],
    [delta, full],
  ] as const) {
    const length = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
    const index = JSON.parse(await file.slice(68, length + 68).text());
    index.images[1] = null;
    const damaged = archive(Buffer.from(JSON.stringify(index)), file.slice(length + 68));
    const events: BackupProgress[] = [];
    await assert.rejects(inspectBackup(damaged, base, { onProgress: (e) => events.push(e) }), {
      message: "Invalid, damaged or unsupported Vitrine backup.",
    });
    assert.deepEqual(events, []);
  }
});

test("queued cancellation prevents the next detached original read", async () => {
  const full = await encodeBackup(source);
  const copy = structuredClone(source);
  const original = copy.pages[0].originals![0];
  let reads = 0;
  class Probe extends Blob {
    override async arrayBuffer() {
      reads++;
      return super.arrayBuffer();
    }
  }
  original.blob = new Probe([original.blob]);
  // Node's unknown browser agent with a window exercises the same defensive
  // detachment path as WebKit. Keep the override local to this test.
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  try {
    assert.ok(detachStoredBlobs());
    for (const base of [undefined, full]) {
      const controller = new AbortController();
      const reason = Error("Stop before the original");
      await assert.rejects(
        encodeBackup(copy, base, {
          signal: controller.signal,
          onProgress({ phase, completed }) {
            if (phase === "encode" && completed === 1)
              queueMicrotask(() => controller.abort(reason));
          },
        }),
        reason,
      );
      assert.equal(reads, 0);
    }
    await encodeBackup(copy);
    assert.equal(reads, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("reject malformed jobs and held page metadata even with intact checksums", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  const cases: ((copy: CabinetCopy) => void)[] = [
    ({ journal }) => Object.assign(journal.jobs[0], { label: {} }),
    ({ journal }) => Object.assign(journal.jobs[0], { reason: [] }),
    ({ journal }) => journal.jobs.push(journal.jobs[0]),
    ({ journal }) => journal.jobs[0].expected.push("one"),
    ({ journal }) => journal.jobs[0].missing.push("unlisted"),
    ({ journal }) => (journal.jobs[0].state = "complete"),
    ({ journal }) => journal.quarantine.push(journal.quarantine[0]),
    ({ journal }) => Object.assign(journal.quarantine[0], { reason: {} }),
    ({ journal }) => Object.assign(journal.quarantine[0].input, { title: 42 }),
    ({ journal }) => Object.assign(journal.quarantine[0].input, { pageText: {} }),
  ];
  for (const change of cases) {
    const next = structuredClone(source);
    change(next);
    await assert.rejects(encodeBackup(next), /Invalid/);
    await assert.rejects(decodeBackup(await rewrite(full, change)), /Invalid/);
    await assert.rejects(decodeBackup(await rewrite(delta, change), full), /Invalid/);
  }
});

test("bind indexed text and PDF originals to verified file parts, including nested and incremental pages", async () => {
  const indexed = structuredClone(source);
  const original = indexed.pages[0].originals![0];
  const digest = createHash("sha256").update("original").digest("hex");
  original.sourceDigest = digest;
  original.pageText = {
    source: "pdf",
    digest,
    boxes: [{ text: "River", x: 0.1, y: 0.2, w: 0.3, h: 0.4 }],
  };
  original.pdfSource = {
    blob: new Blob(["%PDF-1.7"]),
    name: "original.pdf",
    digest: createHash("sha256").update("%PDF-1.7").digest("hex"),
  };
  const full = await encodeBackup(indexed);
  const delta = await encodeBackup(indexed, full);
  const restored = (await decodeBackup(delta, full)).pages[0].originals![0];
  assert.deepEqual(restored.pageText, original.pageText);
  assert.equal(await restored.pdfSource!.blob.text(), "%PDF-1.7");
  for (const patch of [
    { pageText: { ...original.pageText, boxes: [{ text: "River", x: 0.9, y: 0, w: 0.4, h: 1 }] } },
    { sourceDigest: "0".repeat(64), pageText: { ...original.pageText, digest: "0".repeat(64) } },
    { pdfSource: { name: "no-file.pdf", digest } },
  ]) {
    const change = (data: CabinetCopy) => Object.assign(data.pages[0].originals![0], patch);
    await assert.rejects(decodeBackup(await rewrite(full, change)), /Invalid/);
    await assert.rejects(decodeBackup(await rewrite(delta, change), full), /Invalid/);
  }
  await assert.rejects(
    decodeBackup(
      await rewrite(delta, (copy) => {
        copy.pages[0].originals![0].pdfSource!.digest = "0".repeat(64);
      }),
      full,
    ),
    /Invalid/,
  );
});

test("repair can preserve dormant text belonging to the previous image", async () => {
  const copy = structuredClone(source);
  const page = copy.pages[0];
  const digest = createHash("sha256").update("before").digest("hex");
  page.sourceDigest = createHash("sha256").update("joined").digest("hex");
  page.imageRevision = "repair";
  page.imageHistory = [
    {
      revision: "repair",
      blob: new Blob(["before"]),
      bytes: 6,
      mime: "image/png",
      width: 1,
      height: 1,
      sourceDigest: digest,
    },
  ];
  page.pageText = { source: "ocr", digest, boxes: [{ text: "Older", x: 0, y: 0, w: 1, h: 1 }] };
  const restored = (await decodeBackup(await encodeBackup(copy))).pages[0];
  assert.deepEqual(restored.pageText, page.pageText);
  assert.notEqual(restored.pageText?.digest, restored.sourceDigest);
  assert.equal(restored.pageText?.digest, restored.imageHistory?.[0].sourceDigest);

  // A new OCR layer on the repaired pixels moves the old text into Undo.
  const full = await encodeBackup(copy);
  const previous = page.imageHistory[0];
  previous.pageText = { ...page.pageText, source: "pdf" };
  page.pageText = { ...page.pageText, digest: page.sourceDigest };
  const delta = await encodeBackup(copy, full);
  for (const current of [
    await decodeBackup(await encodeBackup(copy)),
    await decodeBackup(delta, full),
  ]) {
    assert.deepEqual(current.pages[0].pageText, page.pageText);
    assert.deepEqual(current.pages[0].imageHistory?.[0].pageText, previous.pageText);
  }
  for (const patch of [{ digest: page.sourceDigest }, { boxes: [] }]) {
    const damaged = await rewrite(delta, (data) =>
      Object.assign(data.pages[0].imageHistory![0].pageText!, patch),
    );
    await assert.rejects(decodeBackup(damaged, full), /Invalid/);
  }
});

test("history-aware archives require a newer writer across nested and held repairs", async () => {
  const format = async (file: Blob) => {
    const size = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
    return JSON.parse(await file.slice(68, 68 + size).text()).format;
  };
  const old = await encodeBackup(source);
  assert.equal(await format(old), "vitrine-1");
  assert.equal(await format(await encodeBackup(source, old)), "vitrine-delta-1");
  for (const kind of ["joined", "held", "dormant"]) {
    const copy = structuredClone(source);
    const row = kind === "held" ? copy.journal.quarantine[0].input : copy.pages[0].originals![0];
    const digest = createHash("sha256").update("prior").digest("hex");
    const text = {
      source: "pdf" as const, digest, boxes: [{ text: "Earlier", x: 0, y: 0, w: 1, h: 1 }],
    };
    row.imageRevision = "r";
    row.imageHistory = [{
      revision: "r", blob: new Blob(["prior"]), bytes: 5, mime: "image/png",
      width: 1, height: 1, sourceDigest: digest,
    }];
    assert.equal(await format(await encodeBackup(copy)), "vitrine-1");
    if (kind === "dormant") row.pageText = text;
    else row.imageHistory[0].pageText = text;
    const full = await encodeBackup(copy);
    assert.equal(await format(full), "vitrine-2");
    async function check(result: CabinetCopy) {
      const restored = kind === "held" ? result.journal.quarantine[0].input : result.pages[0].originals![0];
      const previous = restored.imageHistory![0];
      assert.deepEqual(kind === "dormant" ? restored.pageText : previous.pageText, text);
      assert.equal(await previous.blob!.text(), "prior");
    }
    await check(await decodeBackup(full));
    for (const base of [old, full]) {
      const delta = await encodeBackup(copy, base);
      assert.equal(await format(delta), "vitrine-delta-2");
      await check(await decodeBackup(delta, base));
      await assert.rejects(decodeBackup(delta), /unsupported/);
      await assert.rejects(decodeBackup(full, base), /unsupported/);
    }
    const removed = await encodeBackup(source, full);
    assert.equal(await format(removed), "vitrine-delta-2");
    const plain = await decodeBackup(removed, full);
    assert.equal(plain.pages[0].originals![0].imageHistory, undefined);
    assert.equal(plain.journal.quarantine[0].input.imageHistory, undefined);
    assert.equal(await plain.pages[0].originals![0].blob.text(), "original");
  }
});

test("unknown and wrong-kind archive versions are refused even with a valid manifest digest", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const [file, base, prefix] of [
    [full, undefined, "vitrine-"],
    [delta, full, "vitrine-delta-"],
  ] as const) {
    const size = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
    const manifest = JSON.parse(await file.slice(68, 68 + size).text());
    const other = base ? "vitrine-2" : "vitrine-delta-2";
    for (const format of [prefix + "0", prefix + "3", prefix + "02", other, null]) {
      const changed = archive(
        Buffer.from(JSON.stringify({ ...manifest, format })),
        file.slice(68 + size),
      );
      await assert.rejects(decodeBackup(changed, base), /unsupported/);
    }
  }
});

test("report original mismatches independently of transport integrity, including deltas", async () => {
  const copy = structuredClone(source);
  const page = copy.pages[0];
  page.sourceDigest = createHash("sha256").update("joined").digest("hex");
  page.originals![0].sourceDigest = "1".repeat(64);
  const full = await encodeBackup(copy);
  assert.deepEqual((await inspectBackup(full)).integrity, { mismatched: 1, unverified: 1 });
  copy.journal.quarantine[0].input.sourceDigest = "2".repeat(64);
  const delta = await encodeBackup(copy, full);
  const result = await inspectBackup(delta, full);
  assert.deepEqual(result.integrity, { mismatched: 2, unverified: 0 });
  assert.equal(await result.data.pages[0].originals![0].blob.text(), "original");
  assert.equal(await result.data.journal.quarantine[0].input.blob.text(), "review");
});

test("stored file errors do not disclose a path while building a backup", async () => {
  const data = structuredClone(source);
  data.pages[0].blob.arrayBuffer = async () => {
    throw new DOMException("private-fixture/user/stored-page.png", "SecurityError");
  };
  await assert.rejects(encodeBackup(data), {
    name: "NotReadableError",
    message: "Could not read the file. Check that it is available and try again.",
  });
});

test("shared immutable inputs are hashed once while encoded duplicates are all checked", async () => {
  let reads = 0;
  class Counted extends Blob {
    override async arrayBuffer() {
      reads++;
      return super.arrayBuffer();
    }
  }
  const copy = structuredClone(source);
  const blob = new Counted(["joined"], { type: "image/png" });
  copy.pages[0].blob = blob;
  copy.pages[0].originals![0].blob = blob;
  copy.journal.quarantine[0].input.blob = blob;
  const full = await encodeBackup(copy);
  assert.equal(reads, 1);
  const encoded = new DataView(await full.slice(0, 4).arrayBuffer()).getUint32(0);
  assert.equal(full.size - 68 - encoded, 3 * blob.size);
  const restored = await decodeBackup(full);
  assert.equal(await restored.pages[0].originals![0].blob.text(), "joined");
  assert.equal(await restored.journal.quarantine[0].input.blob.text(), "joined");
  await assert.rejects(decodeBackup(new Blob([full.slice(0, -1), "!"])), /Invalid/);
  const delta = await encodeBackup(copy, full);
  assert.equal(reads, 2);
  assert.deepEqual((await inspectBackup(delta, full)).integrity, { mismatched: 0, unverified: 3 });
});

test("delta must still verify discarded bytes of a base, even for a complete deletion", async () => {
  const full = await encodeBackup(source);
  const empty = { ...source, pages: [], journal: { jobs: [], quarantine: [] } };
  const delta = await encodeBackup(empty, full);
  const corrupt = new Blob([full.slice(0, -1), "!"]);
  for (const operation of [
    () => inspectBackup(delta, corrupt),
    () => encodeBackup(empty, corrupt),
    () => decodeBackup(delta, corrupt),
  ])
    await assert.rejects(operation(), /Invalid/);
});

test("identical payloads with different MIME types retain their own type after full and delta restore", async () => {
  const copy = structuredClone(source);
  copy.pages[0].blob = new Blob(["joined"], { type: "image/png" });
  copy.pages[0].originals![0].blob = new Blob(["joined"], { type: "image/jpeg" });
  const full = await encodeBackup(copy);
  const delta = await encodeBackup(copy, full);
  for (const restored of [await decodeBackup(full), await decodeBackup(delta, full)]) {
    assert.equal(restored.pages[0].blob.type, "image/png");
    assert.equal(restored.pages[0].originals![0].blob.type, "image/jpeg");
    assert.equal(await restored.pages[0].originals![0].blob.text(), "joined");
  }
});

test("restored delta never depends on media containing the base or the delta", async () => {
  let online = true;
  class Removable extends Blob {
    override slice(start?: number, end?: number, type?: string): Blob {
      return new Removable([super.slice(start, end, type)], { type });
    }
    override async arrayBuffer() {
      if (!online) throw Error("Media removed");
      return super.arrayBuffer();
    }
  }
  const full = new Removable([await encodeBackup(source)]);
  const copy = structuredClone(source);
  copy.pages[0].blob = new Blob(["edited"]);
  const delta = new Removable([await encodeBackup(copy, full)]);
  const restored = await decodeBackup(delta, full);
  online = false;
  await assert.rejects(full.slice().arrayBuffer(), /removed/);
  for (const [blob, expected] of [
    [restored.pages[0].blob, "edited"],
    [restored.pages[0].originals![0].blob, "original"],
    [restored.journal.quarantine[0].input.blob, "review"],
  ] as const) {
    assert.equal(new TextDecoder().decode(await blob.arrayBuffer()), expected);
  }
});

test("file-backed full and mixed delta restores can be exported again after media loss", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vitrine-file-backup-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const basePath = join(dir, "full.vitrine"),
    editPath = join(dir, "edits.vitrine");
  const image = Buffer.alloc(512 * 1024 + 7, 63);
  const changed = Buffer.alloc(512 * 1024 + 9, 94);
  const copy = structuredClone(source);
  const original = copy.pages[0].originals![0];
  original.blob = new Blob([image], { type: "image/png" });
  original.bytes = image.length;
  copy.journal.quarantine[0].input.blob = original.blob.slice(0, image.length, "image/jpeg");
  await writeFile(basePath, new Uint8Array(await (await encodeBackup(copy)).arrayBuffer()));
  const base = await openAsBlob(basePath);
  copy.pages[0].blob = new Blob([changed], { type: "image/png" });
  copy.pages[0].bytes = changed.length;
  await writeFile(editPath, new Uint8Array(await (await encodeBackup(copy, base)).arrayBuffer()));
  const delta = await openAsBlob(editPath);
  assert.ok(delta.size >= changed.length && delta.size < changed.length + image.length);
  const complete = await decodeBackup(base);
  const mixed = await decodeBackup(delta, base);

  // A Blob wrapper around a File slice can still depend on its backing file.
  for (const [path, file] of [
    [basePath, base],
    [editPath, delta],
  ] as const) {
    const dependent = new Blob([file.slice(-1)]);
    await truncate(path, 0);
    await assert.rejects(dependent.arrayBuffer(), { name: "NotReadableError" });
  }
  for (const restored of [complete, mixed]) {
    const roundtrip = await decodeBackup(await encodeBackup(restored));
    const current = roundtrip.pages[0];
    const held = roundtrip.journal.quarantine[0].input.blob;
    assert.deepEqual(
      Buffer.from(await current.blob.arrayBuffer()),
      restored === mixed ? changed : Buffer.from("joined"),
    );
    assert.deepEqual(Buffer.from(await current.originals![0].blob.arrayBuffer()), image);
    assert.equal(current.originals![0].blob.type, "image/png");
    assert.deepEqual(Buffer.from(await held.arrayBuffer()), image);
    assert.equal(held.type, "image/jpeg");
  }
});

test("progress counts originals, held pages and reused bytes in each phase", async () => {
  const full = await encodeBackup(source);
  const events: BackupProgress[] = [];
  const options = { onProgress: (event: BackupProgress) => events.push(event) };
  const expected = (phase: BackupProgress["phase"]) =>
    [0, 1, 2, 3].map((completed) => ({ phase, completed, total: 3 }));
  const delta = await encodeBackup(source, full, options);
  assert.deepEqual(events.splice(0), [...expected("base"), ...expected("encode")]);
  await inspectBackup(delta, full, options);
  assert.deepEqual(events.splice(0), [...expected("base"), ...expected("verify")]);
  const empty = await encodeBackup({ ...source, pages: [], journal: { jobs: [], quarantine: [] } });
  await decodeBackup(empty, undefined, options);
  assert.deepEqual(events, [{ phase: "verify", completed: 0, total: 0 }]);
});

test("base, encode and verification cancellation stop the job and permit a clean retry", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const target of ["base", "encode", "verify"]) {
    const controller = new AbortController();
    const events: BackupProgress[] = [];
    const options = {
      signal: controller.signal,
      onProgress(event: BackupProgress) {
        events.push(event);
        if (event.phase === target && event.completed === 1) controller.abort();
      },
    };
    const operation =
      target === "encode"
        ? encodeBackup(source, full, options)
        : inspectBackup(delta, full, options);
    await assert.rejects(operation, { name: "AbortError" });
    assert.deepEqual(events.at(-1), { phase: target, completed: 1, total: 3 });
  }
  const restored = await decodeBackup(await encodeBackup(source, full), full);
  assert.equal(await restored.pages[0].blob.text(), "joined");
});

test("an abort before reading or during a part read prevents further file access", async () => {
  const controller = new AbortController();
  const reason = new Error("Stop reading");
  const full = await encodeBackup(source);
  const first = new DataView(await full.slice(0, 4).arrayBuffer()).getUint32(0) + 68;
  const reads: number[] = [];
  class Interrupt extends Blob {
    override slice(start = 0, end?: number, type?: string) {
      reads.push(start);
      const slice = super.slice(start, end, type);
      if (start === first) {
        const read = slice.arrayBuffer.bind(slice);
        slice.arrayBuffer = async () => {
          const bytes = await read();
          controller.abort(reason);
          return bytes;
        };
      }
      return slice;
    }
  }
  const media = new Interrupt([full]);
  const options = { signal: controller.signal };
  await assert.rejects(decodeBackup(media, undefined, options), reason);
  assert.equal(reads.at(-1), first);
  reads.length = 0;
  await assert.rejects(inspectBackup(media, undefined, options), reason);
  await assert.rejects(encodeBackup(source, media, options), reason);
  assert.deepEqual(reads, []);
});

test("a nested PDF moved into a held page survives full and incremental restore", async () => {
  const copy = structuredClone(source);
  const original = copy.pages[0].originals![0];
  const bytes = "%PDF-1.7\nheld attachment";
  const digest = createHash("sha256").update(bytes).digest("hex");
  original.pdfSource = {
    digest,
    blob: new Blob([bytes], { type: "application/pdf" }),
    name: "source.pdf",
  };
  const full = await encodeBackup(copy);
  const held = copy.journal.quarantine[0];
  held.input.originals = [structuredClone(copy.pages[0])];
  const duplicate = collectPdfOriginals(copy.pages, { review: [held] });
  assert.equal(duplicate.size, 1);
  assert.equal(duplicate.get(digest)?.heldOnly, false);
  copy.pages = [];
  const heldFull = await encodeBackup(copy);
  const delta = await encodeBackup(copy, full);
  for (const restored of [await decodeBackup(heldFull), await decodeBackup(delta, full)]) {
    assert.equal(restored.pages.length, 0);
    const originals = collectPdfOriginals(restored.pages, { review: restored.journal.quarantine });
    assert.equal(originals.size, 1);
    const attachment = originals.get(digest)!;
    assert.equal(attachment.heldOnly, true);
    assert.equal(attachment.source.name, "source.pdf");
    assert.equal(attachment.source.blob.type, "application/pdf");
    assert.equal(await attachment.source.blob.text(), bytes);
    assert.equal(restored.journal.quarantine.length, 1);
  }
  const tamper = (data: CabinetCopy) => {
    data.journal.quarantine[0].input.originals![0].originals![0].pdfSource!.digest = "0".repeat(64);
  };
  await assert.rejects(decodeBackup(await rewrite(delta, tamper), full), /original PDF checksum/);
});

test("a PDF attached directly to a held page can be located without a visible render", async () => {
  const copy = structuredClone(source);
  copy.pages = [];
  const digest = createHash("sha256").update("pdf").digest("hex");
  copy.journal.quarantine[0].input.pdfSource = {
    blob: new Blob(["pdf"]),
    digest,
    name: "review.pdf",
  };
  const restored = await decodeBackup(await encodeBackup(copy));
  const originals = collectPdfOriginals([], { review: restored.journal.quarantine });
  assert.equal(originals.get(digest)?.heldOnly, true);
  assert.equal(await originals.get(digest)?.source.blob.text(), "pdf");
});

test("full, incremental and base preflight reject damaged notes even with valid checksums", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  const damage = (copy: CabinetCopy) => {
    copy.preferences["vitrine-notebook-v1"] = JSON.stringify([{ id: "j", text: "private text" }]);
  };
  const broken = structuredClone(source);
  damage(broken);
  const malformed = await rewrite(full, damage);
  const error = { message: "Invalid backup preference vitrine-notebook-v1. Restore cancelled." };
  await assert.rejects(encodeBackup(broken), error);
  await assert.rejects(decodeBackup(malformed), error);
  await assert.rejects(encodeBackup(source, malformed), error);
  await assert.rejects(decodeBackup(await rewrite(delta, damage), full), error);
  await assert.rejects(decodeBackup(delta, malformed), error);
});

test("an image reference cannot masquerade as empty preferences", async () => {
  const full = await encodeBackup(source);
  const malformed = await rewrite(full, (copy) => {
    Object.assign(copy, { preferences: { imagePart: 0 } });
  });
  await assert.rejects(decodeBackup(malformed), /Invalid backup preferences/);
});

test("legacy partial settings and notes retain exact strings across a metadata-only delta", async () => {
  const legacy = {
    ...source,
    preferences: {
      "vitrine-progress": '{"seen":["old"]}',
      "vitrine-reader:unsorted": '{"rtl":false}',
      "vitrine-future": "opaque extension",
      "vitrine-future-empty": null,
    },
  };
  const full = await encodeBackup(legacy);
  assert.deepEqual((await decodeBackup(full)).preferences, legacy.preferences);
  const notes = ["old", "j"].map((id) => ({
    id,
    series: "Story",
    chapter: "12.10",
    page: 1,
    tags: ["é"],
    text: "Note\n" + id,
    changed: "today",
  }));
  const preferences = {
    ...legacy.preferences,
    "vitrine-notebook-v1": JSON.stringify(notes, null, 2),
    "vitrine-reader:unsorted": null,
  };
  const delta = await encodeBackup({ ...legacy, preferences }, full);
  assert.deepEqual((await decodeBackup(delta, full)).preferences, preferences);
});

test("a delta captures the requested cabinet before base verification yields", async () => {
  const full = await encodeBackup(source);
  const current = structuredClone(source);
  let edited = false;
  const delta = await encodeBackup(current, full, {
    onProgress({ phase }) {
      if (phase !== "base" || edited) return;
      edited = true;
      current.pages.length = 0;
      current.journal.quarantine.length = 0;
      current.preferences["vitrine-theme"] = "archive";
    },
  });
  assert.ok(edited);
  const saved = await decodeBackup(delta, full);
  assert.equal(saved.preferences["vitrine-theme"], "midnight");
  assert.equal(await saved.pages[0].blob.text(), "joined");
  assert.equal(await saved.journal.quarantine[0].input.blob.text(), "review");
});

test("a late metadata repair cannot make an invalid captured manifest exportable", async () => {
  const current = structuredClone(source);
  current.journal.jobs[0].missing = ["unknown"];
  await assert.rejects(
    encodeBackup(current, undefined, {
      onProgress() {
        current.journal.jobs[0].missing = ["two"];
      },
    }),
    /Invalid Vitrine backup source inventory/,
  );
});

test("transfer verification requires all source digests in order and checks every byte", async () => {
  const digests = ["first", "second"].map((text) => createHash("sha256").update(text).digest("hex"));
  const copy = structuredClone(source);
  copy.journal = { jobs: [], quarantine: [] };
  copy.pages = ["first", "second"].map((text, i) => ({
    ...metadata,
    id: text,
    order: i,
    savedAt: i,
    sourceDigest: digests[i],
    blob: new Blob([text]),
    bytes: text.length,
  }));
  const full = await encodeBackup(copy);
  const expected = copy.pages.map(({ notes, sourceDigest }) => ({ notes, sourceDigest }));
  await verifyTransferBackup(full, expected);
  await assert.rejects(verifyTransferBackup(full, [...expected].reverse()), /Incomplete/);
  await assert.rejects(verifyTransferBackup(full, expected.slice(1)), /Incomplete/);
  const damaged = new Blob([full.slice(0, -1), "!"]);
  await assert.rejects(verifyTransferBackup(damaged, expected), /Invalid/);
  copy.pages[0].sourceDigest = digests[1];
  await assert.rejects(
    verifyTransferBackup(await encodeBackup(copy), copy.pages),
    /Incomplete/,
  );
  copy.pages[0].sourceDigest = undefined;
  await assert.rejects(
    verifyTransferBackup(await encodeBackup(copy), copy.pages),
    /Incomplete/,
  );
});

for (const [label, damage] of Object.entries({
  "a raw imagePart impersonating an original"(copy: CabinetCopy) {
    // The held and visible images have different bytes but identical sizes.
    // A reference to part zero would silently substitute the visible image.
    Object.assign(copy.journal.quarantine[0].input, { blob: { imagePart: 0 } });
  },
  "a reserved binary reference hidden in extension metadata"(copy: CabinetCopy) {
    Object.assign(copy.pages[0], { extension: { imagePart: 0 } });
  },
  "a sparse tag array serialized with a null entry"(copy: CabinetCopy) {
    copy.pages[0].tags = new Array<string>(1);
  },
  "a preference map serialized as empty settings"(copy: CabinetCopy) {
    Object.assign(copy, { preferences: new Map(Object.entries(copy.preferences)) });
  },
  "a nonfinite setting serialized as a reset"(copy: CabinetCopy) {
    Object.assign(copy.preferences, { "vitrine-theme": NaN });
  },
  "an undefined setting dropped by JSON"(copy: CabinetCopy) {
    Object.assign(copy.preferences, { "vitrine-theme": undefined });
  },
  "page notes converted from a Date"(copy: CabinetCopy) {
    Object.assign(copy.pages[0], { notes: new Date(0) });
  },
})) {
  test("full and incremental snapshots reject " + label, async () => {
    const full = await encodeBackup(source);
    for (const base of [undefined, full]) {
      const copy = structuredClone(source);
      damage(copy);
      await assert.rejects(encodeBackup(copy, base), /invalid/i);
    }
  });
}

test("legacy pages and omitted optional fields survive cancellation and a fresh retry", async () => {
  const copy = structuredClone(source);
  const page = copy.pages[0];
  Reflect.deleteProperty(page, "tags");
  Reflect.deleteProperty(page, "order");
  page.sourceDigest = undefined;
  copy.preferences["vitrine-theme"] = null;
  const full = await encodeBackup(copy);
  for (const base of [undefined, full]) {
    const controller = new AbortController();
    const reason = new Error("Stop at the last binary part");
    await assert.rejects(
      encodeBackup(copy, base, {
        signal: controller.signal,
        onProgress({ phase, completed, total }) {
          if (phase === "encode" && completed === total) controller.abort(reason);
        },
      }),
      reason,
    );
    const restored = await decodeBackup(await encodeBackup(copy, base), base);
    assert.equal(restored.pages[0].order, undefined);
    assert.equal(restored.pages[0].tags, undefined);
    assert.equal(restored.preferences["vitrine-theme"], null);
    assert.equal(await restored.pages[0].blob.text(), "joined");
    assert.equal(await restored.journal.quarantine[0].input.blob.text(), "review");
  }
});

test("an abort queued by progress prevents even the next payload slice", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const phase of ["verify", "base"]) {
    const controller = new AbortController();
    const reason = new Error("Stop between parts");
    const reads: number[] = [];
    class Probe extends Blob {
      override slice(start = 0, end?: number, type?: string) {
        if (controller.signal.aborted) reads.push(start);
        return super.slice(start, end, type);
      }
    }
    const input = new Probe([full]);
    const options = {
      signal: controller.signal,
      onProgress(event: BackupProgress) {
        if (event.phase === phase && event.completed === 1)
          queueMicrotask(() => controller.abort(reason));
      },
    };
    const check =
      phase === "base"
        ? inspectBackup(delta, input, options)
        : inspectBackup(input, undefined, options);
    await assert.rejects(check, reason);
    assert.deepEqual(reads, []);
  }
});

test("a deferred stop at the last verification report wins before metadata validation", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  const empty = await encodeBackup({ ...source, pages: [], journal: { jobs: [], quarantine: [] } });
  for (const [file, base] of [[full, undefined], [delta, full], [empty, undefined]] as const) {
    const controller = new AbortController();
    const reason = new Error("Stop before validating the manifest");
    await assert.rejects(
      inspectBackup(file, base, {
        signal: controller.signal,
        onProgress({ phase, completed, total }) {
          if (phase === "verify" && completed === total)
            setTimeout(() => controller.abort(reason), 0);
        },
      }),
      reason,
    );
    await inspectBackup(file, base);
  }
});

test("a paired delta rechecks every base byte without copying live verified images twice", async () => {
  let damaged = false;
  class Medium extends Blob {
    override slice(start?: number, end?: number, type?: string) {
      const bytes = super.slice(start, end, type);
      // Only damage a payload. Leave the checksummed index intact.
      return damaged && start && start > 68 ? new Blob([new Uint8Array(bytes.size)]) : bytes;
    }
  }
  const full = new Medium([await encodeBackup(source)]);
  const delta = await encodeBackup(source, full);
  const prior = await decodeBackup(full);
  Object.defineProperty(prior.pages[0].blob, "slice", { value: () => new Blob(["edited"]) });
  const Original = globalThis.Blob;
  let detached = 0;
  globalThis.Blob = new Proxy(Original, {
    construct(ctor, args, target) {
      for (const part of args[0] ?? []) if (part instanceof ArrayBuffer) detached += part.byteLength;
      return Reflect.construct(ctor, args, target);
    },
  });
  try {
    const result = await decodeBackup(delta, full);
    assert.equal(await result.pages[0].blob.text(), "joined");
    assert.equal(await prior.pages[0].blob.text(), "joined");
    damaged = true;
    await assert.rejects(decodeBackup(delta, full), /damaged/);
    assert.equal(detached, 0);
  } finally {
    globalThis.Blob = Original;
  }
});

test("every binary reference is single-use even when all other parts are present", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  function duplicate(copy: CabinetCopy) {
    const held = copy.journal.quarantine[0];
    copy.journal.quarantine.push({ ...held, id: "second", rowKey: "unsorted\n2" });
  }
  const bad = await rewrite(full, duplicate);
  await assert.rejects(decodeBackup(bad), /Invalid/);
  await assert.rejects(encodeBackup(source, bad), /Invalid/);
  await assert.rejects(decodeBackup(await rewrite(delta, duplicate), full), /Invalid/);
});

test("invalid part declarations fail before reading the full base or any payload", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  for (const [file, base] of [[full, undefined], [delta, full]] as const) {
    const size = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
    const raw = await file.slice(68, 68 + size).text();
    for (const part of [null, { size: 4, type: "image/png", hash: "invalid" }, {size: -1}, {fromBase: false}]) {
      const manifest = JSON.parse(raw);
      const end = manifest.images.length - 1;
      manifest.images[end] = part === null ? null : { ...manifest.images[end], ...part };
      const damaged = archive(Buffer.from(JSON.stringify(manifest)), file.slice(68 + size));
      const events: BackupProgress[] = [];
      await assert.rejects(decodeBackup(damaged, base, {onProgress: event => events.push(event)}), /Invalid/);
      assert.deepEqual(events, []);
    }
  }
});

test("a missing or malformed delta base ID never reads the selected base", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  const size = new DataView(await delta.slice(0, 4).arrayBuffer()).getUint32(0);
  const index = JSON.parse(await delta.slice(68, 68 + size).text());
  let reads = 0;
  class Observed extends Blob {
    override slice(start?: number, end?: number, type?: string) {
      reads++;
      return super.slice(start, end, type);
    }
  }
  const observed = new Observed([full]);
  for (const base of [undefined, "invalid", "z".repeat(64), null]) {
    const invalid = archive(Buffer.from(JSON.stringify({ ...index, base })), delta.slice(68 + size));
    await assert.rejects(decodeBackup(invalid, observed), /Invalid|different full/);
    assert.equal(reads, 0);
  }
});

test("incompatible full and delta indexes fail before touching either payload", async () => {
  const full = await encodeBackup(source);
  const next = structuredClone(source);
  next.pages[0].blob = new Blob(["changed"]);
  const delta = await encodeBackup(next, full);
  const other = await encodeBackup({ ...source, preferences: {} });
  const size = new DataView(await delta.slice(0, 4).arrayBuffer()).getUint32(0);
  const raw = await delta.slice(68, 68 + size).text();
  let payloadBytes = 0;
  class Observed extends Blob {
    override slice(start?: number, end?: number, type?: string) {
      const part = super.slice(start, end, type);
      if (start && start > 68) payloadBytes += part.size;
      return part;
    }
  }
  const selected = new Observed([delta]);
  await assert.rejects(inspectBackup(selected, new Observed([other])), /different full/);
  assert.equal(payloadBytes, 0);
  for (const change of [{ hash: "0".repeat(64) }, { size: 99 }]) {
    const index = JSON.parse(raw);
    Object.assign(index.images.at(-1), change);
    const invalid = archive(Buffer.from(JSON.stringify(index)), delta.slice(68 + size));
    await assert.rejects(inspectBackup(new Observed([invalid]), new Observed([full])), /Invalid/);
    assert.equal(payloadBytes, 0);
  }
  const result = await inspectBackup(selected, new Observed([full]));
  assert.equal(await result.data.pages[0].blob.text(), "changed");
  assert.equal(payloadBytes, 6 + 8 + 6 + 7);
});

test("a wrong full manifest stops before either payload, even with identical images", async () => {
  let payloadReads = 0;
  class Observed extends Blob {
    override slice(start?: number, end?: number, type?: string) {
      if (start !== undefined && start > 68) payloadReads++;
      return super.slice(start, end, type);
    }
  }
  const full = await encodeBackup(source);
  const other = new Observed([await encodeBackup({ ...source, preferences: {} })]);
  const changed = structuredClone(source);
  changed.pages[0].blob = new Blob(["edited"]);
  const delta = new Observed([await encodeBackup(changed, full)]);
  const events: BackupProgress[] = [];
  await assert.rejects(
    decodeBackup(delta, other, { onProgress: (event) => events.push(event) }),
    /different full/,
  );
  assert.equal(payloadReads, 0);
  assert.deepEqual(events, []);

  // The right index is necessary but insufficient. Check even the old image
  // that was entirely replaced by this update before accepting the pair.
  const first = 68 + new DataView(await full.slice(0, 4).arrayBuffer()).getUint32(0);
  const damaged = new Blob([full.slice(0, first), "!", full.slice(first + 1)]);
  await assert.rejects(decodeBackup(delta, damaged), /damaged/);
  const restored = await decodeBackup(delta, new Observed([full]));
  assert.equal(payloadReads, 4);
  assert.equal(await restored.pages[0].blob.text(), "edited");
});

test("reused parts must match both digest and size in the verified full index before scanning", async () => {
  const full = await encodeBackup(source);
  const delta = await encodeBackup(source, full);
  const length = new DataView(await delta.slice(0, 4).arrayBuffer()).getUint32(0);
  const parsed = JSON.parse(await delta.slice(68, 68 + length).text());
  const last = parsed.images.at(-1);
  assert.equal(last.fromBase, true);
  let reads = 0;
  class Medium extends Blob {
    override slice(start?: number, end?: number, type?: string) {
      if (start !== undefined && start > 68) reads++;
      return super.slice(start, end, type);
    }
  }
  const medium = new Medium([full]);
  for (const change of [{ hash: "a".repeat(64) }, { size: last.size + 1 }]) {
    const index = structuredClone(parsed);
    Object.assign(index.images.at(-1), change);
    const broken = archive(Buffer.from(JSON.stringify(index)), delta.slice(68 + length));
    await assert.rejects(decodeBackup(broken, medium), /damaged/);
    assert.equal(reads, 0);
  }
  const restored = await decodeBackup(delta, medium);
  assert.equal(reads, 3);
  assert.equal(await restored.journal.quarantine[0].input.blob.text(), "review");
});
