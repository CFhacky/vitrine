// Only an explicitly initialized, trusted Linux test copy can store progress.
// The receipt detects accidental moves to a different filesystem object.
// It is not an authentication mechanism or a replacement for backup verification.
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

function requireTrial(valid) {
  if (!valid) throw Error("Choose an initialized trial copy.");
}

async function identify(directory) {
  requireTrial(process.platform === "linux");
  const root = resolve(directory);
  const storage = join(root, "recovered");
  const receipt = join(root, "catalog-digest");
  const identities = [];
  for (const path of [
    root,
    storage,
    join(storage, "objects"),
    join(storage, "catalog.sqlite"),
    receipt,
  ]) {
    const info = await lstat(path, { bigint: true });
    requireTrial(info.uid === BigInt(process.getuid()) && (await realpath(path)) === path);
    if (path === root || path === storage || path === join(storage, "objects"))
      requireTrial(info.isDirectory() && (info.mode & 0o077n) === 0n);
    else requireTrial(info.isFile() && info.nlink === 1n);
    if (path === receipt) requireTrial(info.size === 64n);
    identities.push(info.dev + ":" + info.ino);
  }
  const digest = await readFile(receipt, "utf8");
  requireTrial(/^[0-9a-f]{64}$/.test(digest));
  const value = createHash("sha256")
    .update(JSON.stringify([...identities, digest]))
    .digest("hex");
  return { storage, digest, value, path: join(root, ".vitrine-reader-trial-v1") };
}

export async function publishTrial(directory, digest) {
  const trial = await identify(directory);
  requireTrial(trial.digest === digest);
  await writeFile(trial.path, trial.value, { flag: "wx", mode: 0o600 });
}

export async function readTrial(directory) {
  const { storage, digest, value, path } = await identify(directory);
  const info = await lstat(path);
  requireTrial(
    info.isFile() &&
      info.nlink === 1 &&
      info.uid === process.getuid() &&
      info.size === 64 &&
      (await readFile(path, "utf8")) === value,
  );
  return { storage, digest, value };
}
