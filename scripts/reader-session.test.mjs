// Failure paths stop before Electron launch. Only the child sees fault hooks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

const launcher = fileURLToPath(new URL("./electron-reader.mjs", import.meta.url));
const probe = `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  const { copyFile, mkdtemp } = fs;
  const fault = process.env.VITRINE_PROBE;
  function capacity() { throw Object.assign(Error("private-full"), { code: "ENOSPC" }); }
  fs.mkdtemp = async (...args) => {
    if (fault === "initial") capacity();
    if (fault === "nested") process.exit(79);
    return mkdtemp(...args);
  };
  if (fault === "cleanup") fs.rm = async () => { throw Error("private-busy"); };
  fs.copyFile = async (...args) => {
    await copyFile(...args);
    if (fault === "copy" || fault === "cleanup") capacity();
    if (process.platform === "win32") process.emit("SIGINT");
    else process.kill(process.pid, "SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  syncBuiltinESMExports();
`;

test("reader staging closes interrupted copies and protects the source", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "private-staging-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const [input, catalog, scratch] = ["input", "catalog", "scratch"].map((name) => join(root, name));
  for (const dir of [input, catalog, scratch]) await mkdir(dir);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
    "base64",
  );
  await writeFile(join(input, "1.png"), png);
  const db = await openLocalLibrary(catalog, input);
  let snapshot;
  try {
    await db.ingest(["1.png"], "copy");
    snapshot = await db.snapshot(root);
  } finally {
    db.close();
  }
  const { directory, catalogDigest } = snapshot;
  for (const fault of ["interrupt", "copy", "initial", "nested", "cleanup"]) {
    await t.test(fault, async () => {
      const temp =
        fault === "nested" ? join(directory, "objects") : await mkdtemp(join(scratch, fault));
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--import",
          "data:text/javascript," + encodeURIComponent(probe),
          launcher,
          join(root, "unused"),
          "--check-snapshot",
          directory,
          catalogDigest,
        ],
        {
          timeout: 30000,
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_NO_WARNINGS: "1",
            VITRINE_PROBE: fault,
            TMPDIR: temp,
            TMP: temp,
            TEMP: temp,
          },
        },
      );
      assert.ifError(result.error);
      assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 1);
      if (fault === "cleanup") {
        assert.equal((await readdir(temp)).length, 1);
        assert.match(result.stderr, /temporary copy may remain/i);
      } else if (fault !== "nested") assert.deepEqual(await readdir(temp), []);
      assert.doesNotMatch(result.stdout + result.stderr, /private-|\.sqlite|\.png/);
      assert.equal(result.status, fault === "interrupt" ? 130 : 1);
      assert.match(
        result.stderr,
        fault === "interrupt" ? /stopped/i : fault === "nested" ? /cannot open/i : /free.*space/i,
      );
    });
  }
});
