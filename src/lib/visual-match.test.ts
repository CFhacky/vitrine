import assert from "node:assert/strict";
import test from "node:test";
import { closestPage, createVisualIndex, createVisualPageKey } from "./visual-match.ts";

test("full visual caches reclaim replaced and out-of-scope pages without retaining bitmaps", async (t) => {
  const painted = new Uint8ClampedArray(32 * 32 * 4);
  painted.fill(255, 32 * 16 * 4);
  const blank = new Uint8ClampedArray(painted.length);
  const white = new Blob(["blank"]);
  let detail = true;
  let opened = 0;
  let closed = 0;
  const canvas = {
    fillRect() {},
    drawImage(bitmap: ImageBitmap) {
      detail = bitmap.width === 320;
    },
    getImageData() {
      return { data: detail ? painted : blank };
    },
  };
  const mocks = {
    document: { createElement: () => ({ getContext: () => canvas }) },
    createImageBitmap: async (blob: Blob) => {
      opened++;
      return {
        width: blob === white ? 400 : 320,
        height: 480,
        close() {
          closed++;
        },
      };
    },
  };
  for (const [key, value] of Object.entries(mocks)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const index = createVisualIndex();
  const query = new Blob(["query"]);
  const candidates = Array.from({ length: 512 }, (_, n) => ({
    id: String(n),
    blob: new Blob([String(n)]),
  }));
  const search = async (pages: typeof candidates, expected: number) => {
    const before = opened;
    const progress: [number, number][] = [];
    const result = await closestPage(
      query,
      pages,
      new AbortController().signal,
      index,
      (checked, skipped) => progress.push([checked, skipped]),
    );
    assert.deepEqual(progress.at(-1), [pages.length, pages.filter((p) => p.blob === white).length]);
    assert.equal(opened - before, expected, "query and uncached candidates");
    assert.equal(opened, closed);
    return result.map((item) => item.id);
  };
  assert.equal((await search(candidates, 513))[0], "0");
  assert.equal((await search(candidates, 1))[0], "0");
  const overflow = [...candidates, { id: "last", blob: new Blob(["last"]) }];
  await search(overflow, 2);
  await search(overflow, 2);
  assert.equal((await search([...candidates].reverse(), 1))[0], "511");
  const original = candidates[0].blob;
  candidates[0].blob = white;
  assert.equal((await search(candidates, 2))[0], "1");
  assert.equal((await search(candidates, 1))[0], "1");
  // Hold the original and all other Blobs strongly. Changing the scope
  // must make their entries reclaimable even without garbage collection.
  const next = [{ id: "0", blob: original }];
  assert.equal((await search(next, 2))[0], "0");
  await search(next, 1);
  await search([candidates[1]], 2);
});

test("comparison keys change on replacement without revision, size edits and removal", () => {
  const row = { id: "same", width: 320, height: 480 };
  const original = new Blob(["synthetic"]);
  let blob: Blob | null = original;
  const key = createVisualPageKey(() => blob);
  const first = key(row);
  assert.deepEqual(key({ ...row }), first);
  assert.notDeepEqual(key({ ...row, width: 640 }), first);
  assert.notDeepEqual(key({ ...row, height: 640 }), first);
  assert.notDeepEqual(key({ ...row, imageRevision: "repair" }), first);
  blob = new Blob(["different"]);
  assert.notDeepEqual(key(row), first);
  blob = null;
  assert.notDeepEqual(key(row), first);
  blob = original;
  assert.deepEqual(key(row), first);
});
