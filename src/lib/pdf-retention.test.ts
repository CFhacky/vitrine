import { strict as assert } from "node:assert";
import test from "node:test";
import type { Piece } from "./cabinet-store.ts";
import { pageDigest } from "./page-digest.ts";
import { applyTransfer, copyHeldPage, copyUndoPage, deleteAndRetain, pdfSourceKey, prepareTransfers, withoutExistingSources } from "./pdf-retention.ts";

function page(id: string): Piece & { blob: Blob } {
  return {
    id,
    title: id,
    artist: "",
    tags: [],
    notes: "",
    host: "",
    shelfId: "s",
    imageUrl: id,
    sourcePage: "book",
    savedAt: 1,
    order: 1,
    width: 1,
    height: 1,
    bytes: 1,
    mime: "image/png",
    blob: new Blob(["x"], { type: "image/png" }),
  };
}

async function fixture() {
  const row = page("joined");
  const repaired = page("repaired");
  repaired.sourceDigest = await pageDigest(repaired.blob);
  repaired.imageRevision = "repair-1";
  repaired.imageHistory = [
    {
      width: 1,
      height: 1,
      mime: "image/png",
      bytes: 1,
      revision: "repair-1",
      sourceDigest: repaired.sourceDigest,
      blob: new Blob(["!"], { type: "image/png" }),
    },
  ];
  const blob = new Blob(["PDF"], { type: "application/pdf" });
  repaired.pdfSource = { name: "source.pdf", blob, digest: await pageDigest(blob) };
  row.originals = [page("legacy"), repaired];
  return row;
}

test("PDF transfer preserves damaged repair history, unverified legacy pages and live labels", async () => {
  const row = await fixture();
  const copies = await prepareTransfers(new Map([[row.id, row]]));
  const live = structuredClone(row);
  live.notes = "newer";
  const [legacy, repaired] = live.originals!;
  const history = repaired.imageHistory![0];
  const before = [live.blob, legacy.blob, repaired.blob, history.blob, repaired.pdfSource!.blob];
  assert.ok(applyTransfer(live, copies));
  const after = [live.blob, legacy.blob, repaired.blob, history.blob, repaired.pdfSource!.blob];
  assert.ok(after.every((blob, i) => blob !== before[i]));
  assert.deepEqual(await Promise.all(after.map((blob) => blob!.text())), [
    "x",
    "x",
    "x",
    "!",
    "PDF",
  ]);
  assert.equal(history.sourceDigest, repaired.sourceDigest);
  assert.equal(legacy.sourceDigest, undefined);
  assert.equal(live.notes, "newer");
});

test("transfer rejects changed targets, nested images, revisions and PDF identity before replacing bytes", async () => {
  const row = await fixture();
  const copies = await prepareTransfers(new Map([[row.id, row]]));
  const edits: ((live: typeof row) => void)[] = [
    (live) => (live.id = "other"),
    (live) => live.savedAt++,
    (live) => live.width++,
    (live) => live.originals![1].imageHistory![0].bytes++,
    (live) => live.originals!.reverse(),
    (live) => (live.originals![0].blob = new Blob(["xx"], { type: "image/png" })),
    (live) => (live.originals![1].imageHistory![0].revision = "repair-2"),
    (live) => (live.originals![1].imageHistory![0].blob = new Blob(["!"], { type: "image/jpeg" })),
    (live) => (live.originals![1].pdfSource!.digest = "0".repeat(64)),
  ];
  for (const edit of edits) {
    const live = structuredClone(row);
    edit(live);
    const original = live.blob;
    assert.equal(applyTransfer(live, copies), false);
    assert.equal(live.blob, original);
  }
});

test("invalid current page and original PDF checksums prevent transfer", async () => {
  for (const target of ["page", "pdf"]) {
    const row = await fixture();
    if (target === "page") row.originals![1].sourceDigest = "0".repeat(64);
    else row.originals![1].pdfSource!.digest = "0".repeat(64);
    await assert.rejects(prepareTransfers(new Map([[row.id, row]])), /checksum/);
  }
});

// Exercise cursor exhaustion and transaction abort independently of browser
// timing. IDB delivers the queued reads before opening the survivor cursor.
test("a vanished recipient cannot silently turn a transfer into final PDF deletion", async () => {
  const donor = (await fixture()).originals![1];
  const recipient = page("recipient");
  const plan = new Map([[recipient.id, { ...recipient, pdfSource: donor.pdfSource }]]);
  const prepared = await prepareTransfers(plan);
  for (const [label, source, copies, shouldAbort] of [
    ["recipient gone", donor, prepared, true],
    ["source moved", page(donor.id), prepared, true],
    ["ordinary last page", donor, new Map(), false],
  ] as const) {
    let aborted = false;
    const read = { result: source, onsuccess: () => {} };
    const scan = { result: null, onsuccess: () => {} };
    const store = {
      transaction: {
        abort: () => {
          aborted = true;
        },
      },
      get: () => read,
      openCursor: () => scan,
      delete: () => {},
    };
    deleteAndRetain(store as unknown as IDBObjectStore, new Set([source.id]), copies);
    read.onsuccess();
    if (source.pdfSource) scan.onsuccess();
    assert.equal(aborted, shouldAbort, label);
  }
});

test("releasing a held spread detaches images, damaged history and PDF without changing the journal", async () => {
  const row = await fixture();
  const copy = await copyHeldPage(row);
  assert.notEqual(copy.blob, row.blob);
  const [legacy, repaired] = copy.originals!;
  const original = row.originals![1];
  assert.notEqual(legacy.blob, row.originals![0].blob);
  assert.notEqual(repaired.blob, original.blob);
  assert.notEqual(repaired.imageHistory![0].blob, original.imageHistory![0].blob);
  assert.notEqual(repaired.pdfSource!.blob, original.pdfSource!.blob);
  assert.equal(await repaired.imageHistory![0].blob!.text(), "!");
  assert.equal(await repaired.pdfSource!.blob.text(), "PDF");
  assert.equal(repaired.imageHistory![0].sourceDigest, original.sourceDigest);
  original.pdfSource!.digest = "0".repeat(64);
  await assert.rejects(copyHeldPage(row), /checksum/);
  assert.equal(await original.pdfSource!.blob.text(), "PDF");
});

test("Undo keeps damaged bytes and their audit digests while held-page release still verifies", async () => {
  for (const target of ["image", "pdf"]) {
    const row = await fixture();
    const child = row.originals![1];
    if (target === "image")
      child.blob = new Blob(["?"], { type: child.blob.type });
    else child.pdfSource!.blob = new Blob(["bad"], { type: "application/pdf" });
    await assert.rejects(copyHeldPage(row), /checksum/);
    const copy = await copyUndoPage(row);
    const saved = copy.originals![1];
    assert.notEqual(saved.blob, child.blob);
    assert.notEqual(saved.pdfSource!.blob, child.pdfSource!.blob);
    assert.equal(saved.sourceDigest, child.sourceDigest);
    assert.equal(saved.pdfSource!.digest, child.pdfSource!.digest);
    assert.equal(await saved.blob.text(), target === "image" ? "?" : "x");
    assert.equal(
      await saved.pdfSource!.blob.text(),
      target === "pdf" ? "bad" : "PDF",
    );
    assert.equal(await saved.imageHistory![0].blob!.text(), "!");
  }
});

test("Undo removes only a PDF inherited by another page of the same source", async () => {
  const row = await fixture();
  const owner = row.originals![1];
  const source = owner.pdfSource!;
  const unrelated = new Set([
    pdfSourceKey("different chapter", source.digest),
    pdfSourceKey(owner.sourcePage, "0".repeat(64)),
  ]);
  assert.equal(withoutExistingSources(row, unrelated).originals![1].pdfSource, source);
  unrelated.add(pdfSourceKey(owner.sourcePage, source.digest));
  assert.equal(withoutExistingSources(row, unrelated).originals![1].pdfSource, undefined);
  assert.equal(owner.pdfSource, source);
});

test("page edits cannot surface paths from unreadable history or PDF originals", async () => {
  for (const target of ["legacy", "history", "pdf"]) {
    const row = await fixture();
    const [legacy, repaired] = row.originals!;
    const source = target === "legacy" ? legacy.blob
      : target === "history" ? repaired.imageHistory![0].blob! : repaired.pdfSource!.blob;
    const read = source.arrayBuffer.bind(source);
    source.arrayBuffer = async () => { throw Error("private-fixture/device/catalog.sqlite"); };
    const plan = new Map([[row.id, row]]);
    await assert.rejects(prepareTransfers(plan), {
      name: "NotReadableError",
      message: "Could not read the file. Check that it is available and try again.",
    });
    source.arrayBuffer = read;
    assert(applyTransfer(row, await prepareTransfers(plan)));
  }
});
