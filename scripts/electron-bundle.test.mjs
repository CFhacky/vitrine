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
