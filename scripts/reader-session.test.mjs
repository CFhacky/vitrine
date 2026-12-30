// Failure paths stop before Electron launch. Only the child sees fault hooks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readerTemporaryRoot } from "./reader-session.mjs";
import { readTrial } from "./reader-trial-root.mjs";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

const launcher = fileURLToPath(new URL("./electron-reader.mjs", import.meta.url));
const probe = `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  import { join } from "node:path";
  let owned;
  const { copyFile, mkdtemp } = fs;
  const fault = process.env.VITRINE_PROBE;
  function capacity() { throw Object.assign(Error("private-full"), { code: "ENOSPC" }); }
  fs.mkdtemp = async (...args) => {
    if (fault === "initial") capacity();
    if (fault === "nested") process.exit(79);
    owned = await mkdtemp(...args);
    return owned;
  };
  if (fault === "cleanup") fs.rm = async () => { throw Error("private-busy"); };
  fs.copyFile = async (...args) => {
    await copyFile(...args);
    if (fault === "killed") process.kill(process.pid, "SIGKILL");
    if (fault === "replacement" || fault === "unrelated") {
      if (fault === "replacement") {
        await fs.rename(owned, owned + "-moved");
        await fs.mkdir(owned);
      }
      await fs.writeFile(join(owned, "foreign"), "preserve");
      capacity();
    }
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
  let snapshot, peer;
  try {
    await db.ingest(["1.png"], "copy");
    snapshot = await db.snapshot(root);
    peer = await db.snapshot(root);
  } finally {
    db.close();
  }
  const { directory, catalogDigest } = snapshot;
  const otherObjects = join(peer.directory, "objects");
  await assert.rejects(readerTemporaryRoot(directory, otherObjects), /outside/);
  if (process.platform === "linux")
    await t.test("explicit trial copy only", async () => {
      const trial = join(root, "trial");
      const initializer = fileURLToPath(new URL("./reader-trial.mjs", import.meta.url));
      function initialize(to) {
        const result = spawnSync(
          process.execPath,
          ["--experimental-strip-types", initializer, directory, catalogDigest, to],
          { encoding: "utf8", timeout: 30000 },
        );
        assert.ifError(result.error);
        return result.status;
      }
      assert.equal(initialize(join(directory, "nested")), 1);
      assert.equal(initialize(join(otherObjects, "trial")), 1);
      assert.equal((await verifyRecoverySnapshot(peer.directory, peer.catalogDigest)).objects, 1);
      assert.equal(initialize(trial), 0);
      assert.equal(initialize(trial), 1);
      await assert.rejects(readTrial(directory));
      const { storage, digest } = await readTrial(trial);
      assert.equal(digest, catalogDigest);
      assert.equal((await verifyRecoverySnapshot(storage, digest)).objects, 1);
      await writeFile(join(trial, "catalog-digest"), "0".repeat(64));
      await assert.rejects(readTrial(trial));
      assert.deepEqual((await readdir(directory)).sort(), ["catalog.sqlite", "objects"]);
    });
  const faults = ["interrupt", "copy", "initial", "nested", "cleanup"];
  if (process.platform === "linux") faults.push("killed", "replacement", "unrelated");
  for (const fault of faults) {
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
          fault === "killed" ? "--preview" : "--check-snapshot",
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
      if (fault === "killed") {
        assert.equal(result.signal, "SIGKILL");
        const entries = await readdir(temp);
        assert.equal(entries.length, 1);
        const dir = join(temp, entries[0]);
        const inspector = fileURLToPath(new URL("./reader-stage.mjs", import.meta.url));
        const inspect = (name) => {
          const report = spawnSync(process.execPath, [inspector, name], {
            encoding: "utf8",
            timeout: 10000,
            env: { ...process.env, TMPDIR: temp },
          });
          assert.ifError(report.error);
          assert.doesNotMatch(report.stdout + report.stderr, /private-|\.sqlite|\.png/);
          return report;
        };
        assert.equal(result.stdout.trim(), "Temporary staging ID " + entries[0]);
        const report = inspect(basename(dir));
        assert.equal(report.status, 0, report.stderr);
        assert.match(report.stdout, /1 managed file/);
        assert.notEqual(inspect("../" + entries[0]).status, 0);
        const marker = (await readdir(dir)).find((name) => name.startsWith(".reader-stage-"));
        const active = marker.replace(/-\d+$/, "-" + process.pid);
        await rename(join(dir, marker), join(dir, active));
        assert.notEqual(inspect(entries[0]).status, 0);
        await rename(join(dir, active), join(dir, marker));
        await symlink(directory, join(dir, "source"));
        assert.notEqual(inspect(entries[0]).status, 0);
        assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 1);
        assert.equal((await readdir(join(dir, "state", "recovered", "objects"))).length, 1);
        return;
      }
      if (fault === "replacement" || fault === "unrelated") {
        const name = (await readdir(temp)).find((entry) => !entry.endsWith("-moved"));
        assert.ok(name);
        assert.equal(await readFile(join(temp, name, "foreign"), "utf8"), "preserve");
        assert.match(result.stderr, /temporary copy may remain/i);
      } else if (fault === "cleanup") {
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
