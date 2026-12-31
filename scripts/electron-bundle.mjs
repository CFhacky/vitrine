// Linux fixtures only. The built files must stay separate from profiles,
// source images, SQLite files, receipts and all other mutable state.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

export function withReadOnlyBundle(dir, exercise) {
  return checkBundle(dir, ["index.html", "main.cjs", "preload.cjs", "reader.js"], exercise);
}

export function withReadOnlyWorkerBundle(dir, exercise) {
  return checkBundle(dir, ["native-import.mjs", "copy-worker.mjs"], exercise);
}

export function withReadOnlyTransferBundle(dir, exercise) {
  return checkBundle(dir, ["main.mjs", "index.html", "preload.cjs", "copy-worker.mjs"], exercise);
}

export function withReadOnlyBackgroundBundle(dir, exercise) {
  return checkBundle(dir, ["main.mjs", "index.html", "run.mjs"], exercise);
}

// Child-process diagnostics can contain the fixture root and profile paths.
// Share only recognized failure codes across the launcher boundary.
export function fixtureCode(code) {
  return [
    "EACCES",
    "ENOENT",
    "ENOTDIR",
    "EEXIST",
    "EROFS",
    "ENOSPC",
    "EDQUOT",
    "EIO",
    "ETIMEDOUT",
    "ERR_ASSERTION",
    "ERR_SQLITE_ERROR",
  ].includes(code)
    ? code
    : "UNKNOWN";
}

async function inventory(dir, files, seal = false) {
  const names = await readdir(dir);
  assert.ok(
    names.length === files.length && files.every((name) => names.includes(name)),
    "Unexpected Electron bundle contents.",
  );
  const win32 = process.platform === "win32";
  const result = [];
  for (const name of files) {
    const path = join(dir, name);
    const entry = await lstat(path);
    assert.ok(entry.isFile() && entry.nlink === 1, "Expected a private regular bundle file.");
    const flags = win32 ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
    const file = await open(path, flags);
    try {
      if (seal && !win32) await file.chmod(0o444);
      const { ino, ctimeNs, mode } = await file.stat({ bigint: true });
      const digest = createHash("sha256")
        .update(await file.readFile())
        .digest("hex");
      result.push({ ino, ctimeNs, mode, digest });
    } finally {
      await file.close();
    }
  }
  return result;
}

async function checkBundle(dir, files, exercise) {
  if (process.platform === "win32") {
    const before = await lstat(dir, { bigint: true });
    assert.ok(before.isDirectory() && !before.isSymbolicLink(), "Expected a private bundle directory.");
    const initial = await inventory(dir, files, false);
    async function check() {
      const current = await lstat(dir, { bigint: true });
      assert.ok(
        current.isDirectory() &&
          !current.isSymbolicLink() &&
          current.dev === before.dev &&
          current.ino === before.ino,
        "Electron bundle directory changed.",
      );
      assert.deepEqual(await inventory(dir, files), initial, "Electron bundle file changed.");
    }
    await exercise(check);
    await check();
    return;
  }
  const folder = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const initial = await inventory(dir, files, true);
    await folder.chmod(0o555);
    const original = await folder.stat({ bigint: true });
    async function check() {
      const current = await lstat(dir, { bigint: true });
      assert.ok(
        current.dev === original.dev &&
          current.ino === original.ino &&
          current.ctimeNs === original.ctimeNs,
        "Electron bundle directory changed.",
      );
      assert.deepEqual(await inventory(dir, files), initial, "Electron bundle file changed.");
    }
    await exercise(check);
    await check();
  } finally {
    // Restore only the launcher's own directory so its temporary files can be removed.
    await folder.chmod(0o700).finally(() => folder.close());
  }
}
