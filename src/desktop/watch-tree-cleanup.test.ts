import assert from "node:assert/strict";
import fs, { type FSWatcher } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { watchTree } from "./watch-tree.ts";

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vitrine-tree-")));
  const root = join(home, "input");
  const leaf = join(root, "本棚", "Part");
  await mkdir(leaf, { recursive: true });
  await writeFile(join(leaf, "Å.png"), "leaf");
  const stop = new AbortController();
  const active = new Set<FSWatcher>();
  const watch = fs.watch;
  const hook = t.mock.method(fs, "watch", (path: string, changed: () => void) => {
    const handle = watch(path, changed);
    active.add(handle);
    handle.once("close", () => active.delete(handle));
    return handle;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    stop.abort();
    for (const handle of active) handle.close();
    hook.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const scan = watchTree(
    root,
    stop.signal,
    () => {},
    () => assert.fail("watch error"),
  );
  async function handles(expected: number) {
    await setImmediate();
    assert.equal(active.size, expected);
  }
  return { home, leaf, stop, scan, handles, opened: () => hook.mock.callCount() };
}

for (const action of ["abort", "redirect"]) {
  test("child watchers close on " + action + " between subscription and enumeration", async (t) => {
    const { home, leaf, stop, scan, handles, opened } = await fixture(t);
    const open = fs.promises.opendir;
    const hook = t.mock.method(fs.promises, "opendir", async (path: string) => {
      if (path === leaf) {
        if (action === "abort") stop.abort();
        else {
          const moved = join(home, "outside");
          await rename(leaf, moved);
          await symlink(moved, leaf, "junction");
        }
      }
      return open(path);
    });
    syncBuiltinESMExports();
    try {
      if (action === "abort") await assert.rejects(scan(), { name: "AbortError" });
      else await assert.rejects(scan(), /watched folder changed|source volume unavailable/i);
      assert.equal(opened(), 2);
      await handles(0);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    if (action === "abort") {
      await assert.rejects(scan(), { name: "AbortError" });
      assert.equal(opened(), 2);
    } else {
      assert.deepEqual((await scan()).files, []);
      await handles(1);
    }
  });
}

test("a normalized duplicate closes subscriptions and a corrected rescan reuses them", async (t) => {
  const { leaf, stop, scan, handles, opened } = await fixture(t);
  const alias = join(leaf, "A\u030a.PNG");
  try {
    await writeFile(alias, "other", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return t.skip("This filesystem already treats the two names as one.");
  }
  await assert.rejects(scan(), /duplicate image paths/i);
  await handles(0);
  await unlink(alias);
  assert.deepEqual(
    (await scan()).files.map((name) => name.normalize("NFC")),
    ["本棚/Part/Å.png"],
  );
  const before = opened();
  await scan();
  assert.equal(opened(), before);
  await handles(2);
  stop.abort();
  await handles(0);
});
