import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, mkdtemp, rename, rm, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { watchTree } from "./watch-tree.ts";

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "vitrine-private-tree-")));
  const stop = new AbortController();
  t.after(async () => {
    stop.abort();
    await rm(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const scan = watchTree(base, stop.signal, () => {}, () => {});
  return { scan, base, stop };
}

test("nested watcher detects loss and directory substitution without printing a path", async (t) => {
  const { scan, base, stop } = await fixture(t);
  const dir = join(base, "Private");
  await mkdir(dir);
  for (const n of [10, 2]) await writeFile(join(dir, n + ".png"), "synthetic");
  const plan = await scan();
  assert.deepEqual(plan.files, ["Private/2.png", "Private/10.png"]);
  await rename(dir, dir + "-replaced");
  await assert.rejects(plan.checkFolders(), /Source volume unavailable/);
  await mkdir(dir);
  await assert.rejects(plan.checkFolders(), /Watched folder changed/);
  const next = await scan();
  assert.deepEqual(next.files, ["Private-replaced/2.png", "Private-replaced/10.png"]);
  stop.abort();
  await assert.rejects(next.checkFolders(), { name: "AbortError" });
  await assert.rejects(scan(), { name: "AbortError" });
});

test("tree scans reject ambiguous names before any catalog writes", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { scan, base } = await fixture(t);
  for (const name of ["Café", "CAFE\u0301"]) await writeFile(join(base, name + ".png"), "test");
  await assert.rejects(scan(), /duplicate image paths/);
  await rm(join(base, "Café.png"));
  const bad = Buffer.concat([Buffer.from(base + "/"), Buffer.from([255]), Buffer.from(".png")]);
  await writeFile(bad, "test");
  await assert.rejects(scan(), /unreadable entries/);
});

test("the 256 directory ceiling includes the root and releases watches on abort", async (t) => {
  const { scan, base, stop } = await fixture(t);
  for (let i = 0; i < 256; i++) await mkdir(join(base, String(i)));
  await assert.rejects(scan(), /256 folders/);
  await rm(join(base, "255"), { recursive: true });
  assert.deepEqual((await scan()).files, []);
  stop.abort();
});
