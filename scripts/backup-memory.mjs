// Node 22.16: node --experimental-strip-types scripts/backup-memory.mjs [--check]
// Count ArrayBuffer bytes explicitly passed to new Blob during each operation.
// This excludes hashing, typed-array inputs, file slices, GC and process RSS.
// Run without --check on an earlier revision to compare the same workload.
import assert from "node:assert/strict";
import { encodeBackup, decodeBackup } from "../src/lib/backup.ts";

const size = 512 * 1024;
const pages = Array.from({ length: 32 }, (_, i) => ({
  id: "page" + i,
  title: "page" + i,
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
  savedAt: 0,
  order: i,
  bytes: size,
  blob: new Blob([new Uint8Array(size).fill(i)]),
}));
const base = {
  shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
  pages,
  journal: { jobs: [], quarantine: [] },
  preferences: {},
};
const full = await encodeBackup(base);

const NativeBlob = globalThis.Blob;
let allocated = 0;
globalThis.Blob = new Proxy(NativeBlob, {
  construct(ctor, args, target) {
    for (const item of args[0] ?? []) {
      if (item instanceof ArrayBuffer) allocated += item.byteLength;
    }
    return Reflect.construct(ctor, args, target);
  },
});
try {
  for (const kept of [0, 1, 10, 32]) {
    allocated = 0;
    const delta = await encodeBackup({ ...base, pages: pages.slice(0, kept) }, full);
    const encodeBytes = allocated;
    allocated = 0;
    const restored = await decodeBackup(delta, full);
    const decodeBytes = allocated;
    assert.equal(restored.pages.length, kept);
    for (const [i, page] of restored.pages.entries()) {
      assert.equal(page.id, pages[i].id);
      assert.deepEqual(await page.blob.arrayBuffer(), await pages[i].blob.arrayBuffer());
    }
    console.log(JSON.stringify({ kept, encodeBytes, decodeBytes }));
    if (process.argv.includes("--check")) {
      assert.equal(encodeBytes, 0, "Encoding copied base bytes");
      assert.ok(decodeBytes <= kept * size, "Decoding copied more than the retained payload");
    }
  }
} finally {
  globalThis.Blob = NativeBlob;
}
