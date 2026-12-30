import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmod, link, lstat, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withReadOnlyBundle } from "./electron-bundle.mjs";

test(
  "the Linux Electron fixture rejects extra state, linked files and changed code",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vitrine-bundle-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const name of ["main.cjs", "preload.cjs", "index.html", "reader.js"])
      await writeFile(join(dir, name), "original");
    const extra = join(dir, "catalog.sqlite");
    const reader = join(dir, "reader.js");
    await writeFile(extra, "state");
    await assert.rejects(withReadOnlyBundle(dir, assert.fail), /unexpected.*contents/i);
    await unlink(extra);
    await unlink(reader);
    await link(join(dir, "main.cjs"), reader);
    await assert.rejects(withReadOnlyBundle(dir, assert.fail), /regular bundle file/i);
    await unlink(reader);
    await writeFile(reader, "original");
    await assert.rejects(
      withReadOnlyBundle(dir, async (check) => {
        await check();
        assert.equal((await lstat(dir)).mode & 0o777, 0o555);
        assert.equal((await lstat(reader)).mode & 0o777, 0o444);
        await chmod(reader, 0o644);
        await writeFile(reader, "modified");
        await chmod(reader, 0o444);
      }),
      /bundle file changed/i,
    );
    assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  },
);

test(
  "an unavailable fixture profile reports a bounded error without exposing private paths",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "絵 本-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Stand in for Electron. Its own diagnostics may include paths even
    // when the fixture's error is a fixed code.
    const executable = join(root, "test host");
    await writeFile(
      executable,
      '#!/bin/sh\necho "$VITRINE_ELECTRON_STATE/private-profile" >&2\necho "Vitrine fixture failure ENOTDIR" >&2\nexit 1\n',
      { mode: 0o700 },
    );
    const launcher = fileURLToPath(new URL("./electron-reader.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [launcher, executable], {
      env: { ...process.env, TMPDIR: root },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "Electron initial launch failed (ENOTDIR).");
    assert.deepEqual(await readdir(root), ["test host"]);
  },
);

test(
  "invalid reader usage and successful private sessions never echo runtime paths",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "private-proof-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const launcher = fileURLToPath(new URL("./electron-reader.mjs", import.meta.url));
    const executable = join(root, "test-host");
    function launch(...args) {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", launcher, executable, ...args],
        {
          env: { ...process.env, TMPDIR: root, NODE_NO_WARNINGS: "1" },
          encoding: "utf8",
          timeout: 30000,
        },
      );
      assert.ifError(result.error);
      return result;
    }
    const { openLocalLibrary } = await import("../src/desktop/local-library.ts");
    const { prepareReaderSession } = await import("./reader-session.mjs");
    const { publishTrial } = await import("./reader-trial-root.mjs");
    const input = await mkdtemp(join(root, "input-"));
    const catalog = await mkdtemp(join(root, "catalog-"));
    const trial = await mkdtemp(join(root, "trial-"));
    await writeFile(
      join(input, "1.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const db = await openLocalLibrary(catalog, input);
    try {
      await db.ingest(["1.png"], "copy");
      const snapshot = await db.snapshot(root);
      await prepareReaderSession(snapshot.directory, snapshot.catalogDigest, trial);
      await publishTrial(trial, snapshot.catalogDigest);
    } finally {
      db.close();
    }
    await writeFile(
      executable,
      '#!/bin/sh\necho "$VITRINE_ELECTRON_TRIAL/private-runtime"\necho "PASS Electron $VITRINE_ELECTRON_FIXTURE"\n',
      { mode: 0o700 },
    );
    const session = launch("--check-trial", trial);
    assert.equal(session.status, 0, session.stderr);
    assert.doesNotMatch(session.stdout + session.stderr, /private-|\.mjs/);
    assert.match(session.stdout, /PASS Electron trial-resume/);
    const invalid = launch("--trial");
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stderr.trim().split("\n").length, 1);
    assert.doesNotMatch(invalid.stderr, /private-|\.mjs/);
  },
);

test(
  "the Windows Electron fixture rejects extra state, hardlinked files and changed code",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vitrine-bundle-win-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const name of ["main.cjs", "preload.cjs", "index.html", "reader.js"])
      await writeFile(join(dir, name), "original");
    const extra = join(dir, "catalog.sqlite");
    const reader = join(dir, "reader.js");
    await writeFile(extra, "state");
    await assert.rejects(withReadOnlyBundle(dir, assert.fail), /unexpected.*contents/i);
    await unlink(extra);
    await unlink(reader);
    await link(join(dir, "main.cjs"), reader);
    await assert.rejects(withReadOnlyBundle(dir, assert.fail), /regular bundle file/i);
    await unlink(reader);
    await writeFile(reader, "original");
    await assert.rejects(
      withReadOnlyBundle(dir, async (check) => {
        await check();
        await writeFile(reader, "modified");
      }),
      /bundle file changed/i,
    );
  },
);
