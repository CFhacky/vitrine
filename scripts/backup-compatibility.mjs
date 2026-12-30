// node --experimental-strip-types scripts/backup-compatibility.mjs ../trusted-v1-checkout
// Exercise real reader and writer code on synthetic records only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { encodeBackup, decodeBackup } from "../src/lib/backup.ts";

assert(process.argv[2], "Supply a trusted earlier checkout containing src/lib/backup.ts");
const earlier = await import(pathToFileURL(resolve(process.argv[2], "src/lib/backup.ts")).href);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const image = (text) => ({
  sourceDigest: digest(text),
  width: 1,
  height: 1,
  mime: "image/png",
  bytes: text.length,
  blob: new Blob([text]),
});
const previous = { ...image("first"), revision: "r" };
const page = {
  ...image("second"),
  id: "page",
  title: "Page",
  shelfId: "unsorted",
  savedAt: 1,
  artist: "",
  notes: "",
  tags: [],
  sourcePage: "",
  imageUrl: "",
  host: "",
  order: 0,
  imageRevision: "r",
  imageHistory: [previous],
};
const copy = {
  pages: [page],
  shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 1 }],
  journal: { jobs: [], quarantine: [] },
  preferences: {},
};
async function check(result) {
  // Blob slices may have a distinct constructor. Compare the payloads.
  assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(copy)));
  assert.equal(await result.pages[0].blob.text(), "second");
  assert.equal(await result.pages[0].imageHistory[0].blob.text(), "first");
}
const old = await earlier.encodeBackup(copy);
const oldDelta = await earlier.encodeBackup(copy, old);
await check(await decodeBackup(old));
await check(await decodeBackup(oldDelta, old));
const basic = await encodeBackup(copy);
await check(await earlier.decodeBackup(basic));
await check(await earlier.decodeBackup(await encodeBackup(copy, basic), basic));

previous.pageText = {
  digest: previous.sourceDigest,
  source: "pdf",
  boxes: [{ text: "Original", x: 0, y: 0, w: 1, h: 1 }],
};
// A preview could carry unfamiliar revision fields through a v1 file.
// Read those files without loss, then protect them on the next export.
const carried = await earlier.encodeBackup(copy);
const recovered = await decodeBackup(carried);
await check(recovered);
await check(await decodeBackup(await earlier.encodeBackup(copy, old), old));
const full = await encodeBackup(recovered);
await check(await decodeBackup(full));
await assert.rejects(earlier.decodeBackup(full), /unsupported/);
for (const base of [old, full]) {
  // A concurrent edit cannot downgrade the already captured manifest.
  const changing = structuredClone(copy);
  const delta = await encodeBackup(changing, base, {
    onProgress() {
      delete changing.pages[0].imageHistory[0].pageText;
    },
  });
  assert.equal(changing.pages[0].imageHistory[0].pageText, undefined);
  await check(await decodeBackup(delta, base));
  await assert.rejects(earlier.decodeBackup(delta, base), /unsupported/);
}
console.log(
  "PASS v1 round trips in both directions. Earlier reader declined revision text in full and incremental archives. Both base versions verified.",
);
