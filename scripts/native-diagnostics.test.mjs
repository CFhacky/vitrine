import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function reject(script, args, guidance) {
  const command = fileURLToPath(new URL(script, import.meta.url));
  const result = spawnSync(process.execPath, ["--experimental-strip-types", command, ...args], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /private-drill-|file:\/\/|node:internal|[a-f0-9]{64}/i);
  assert.match(result.stderr, guidance);
}

test("the recovery drill identifies the unusable scratch folder without printing paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "private-drill-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const missing = join(root, "private-drill-unavailable");
  reject("native-recovery.mjs", [missing, root], /first scratch directory/i);
  reject("native-recovery.mjs", [root, missing], /second scratch directory/i);
  reject("native-recovery.mjs", [root, root], /different filesystems/i);
  assert.deepEqual(await readdir(root), []);
});

test("the rollback drill distinguishes missing and modified sources without printing paths or digests", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "private-drill-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  reject("native-rollback.mjs", [], /checkout of c2be466/i);
  reject("native-rollback.mjs", [root], /cannot read .*local-library\.ts.*c2be466/i);
  const desktop = join(root, "src", "desktop");
  await mkdir(desktop, { recursive: true });
  await writeFile(join(desktop, "local-library.ts"), "private-drill-untrusted");
  reject("native-rollback.mjs", [root], /unmodified c2be466/i);
});
