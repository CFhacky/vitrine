import assert from "node:assert/strict";
import test from "node:test";
import { encodeBackup, decodeBackup, type CabinetCopy } from "./backup.ts";

const source = {
  shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
  pages: [
    {
      id: "j",
      title: "Joined",
      tags: [],
      shelfId: "unsorted",
      blob: new Blob(["joined"]),
      originals: [{ id: "old", blob: new Blob(["original"]) }],
    },
  ],
  journal: { jobs: [], quarantine: [{ id: "held", input: { blob: new Blob(["review"]) } }] },
  preferences: { "vitrine-theme": "midnight" },
} as unknown as CabinetCopy;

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
