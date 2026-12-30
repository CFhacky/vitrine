// Linux, synthetic inputs only. Pass an existing absolute Electron executable.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";
import { fixturePng } from "./fixture-png.mjs";

const root = await mkdtemp(join(tmpdir(), "vitrine-trial-proof-"));
try {
  const input = join(root, "input"),
    live = join(root, "live"),
    trial = join(root, "copy");
  await mkdir(input);
  await mkdir(live);
  for (let n = 1; n <= 3; n++) await writeFile(join(input, n + ".png"), fixturePng(n));
  const writer = await openLocalLibrary(live, input);
  let snapshot;
  try {
    await writer.ingest(["1.png", "3.png"], "copy");
    await writer.ingest(["2.png"], "reference");
    snapshot = await writer.snapshot(root);
  } finally {
    writer.close();
  }
  await rm(input, { recursive: true });
  const { directory, catalogDigest } = snapshot;
  function run(script, args, expected = 1) {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", fileURLToPath(new URL(script, import.meta.url)), ...args],
      {
        encoding: "utf8",
        timeout: 150000,
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.ok(![root, catalogDigest, "1.png"].some((value) => output.includes(value)));
    assert.equal(result.status, expected, result.stderr);
    return output;
  }
  const init = (dest, expected, digest = catalogDigest) =>
    run("./reader-trial.mjs", [directory, digest, dest], expected);
  const proof = (dest, expected) =>
    run("./electron-reader.mjs", [process.argv[2], "--check-trial", dest], expected);
  init(directory);
  init(join(directory, "nested"));
  init(join(root, "failed"), 1, "0".repeat(64));
  proof(join(root, "failed"));
  proof(live);
  proof(directory);
  init(trial, 0);
  init(trial);
  const alias = join(root, "alias");
  await symlink(trial, alias);
  proof(alias);
  const clone = join(root, "duplicate");
  await cp(trial, clone, { recursive: true });
  proof(clone);
  const objects = join(trial, "recovered", "objects");
  const image = join(objects, (await readdir(objects))[0]);
  const savedImage = await readFile(image);
  await writeFile(image, fixturePng(9));
  proof(trial);
  assert.deepEqual((await readdir(join(trial, "recovered"))).sort(), ["catalog.sqlite", "objects"]);
  await writeFile(image, savedImage);
  const output = proof(trial, 0);
  assert.deepEqual((await readdir(trial)).sort(), [
    ".vitrine-reader-trial-v1",
    "catalog-digest",
    "recovered",
  ]);
  assert.match(output, /PASS Electron trial-first/);
  assert.match(output, /PASS Electron trial-resume/);
  const storage = join(trial, "recovered");
  const marker = join(storage, ".vitrine-resume-v1");
  const saved = await readFile(marker);
  const book = await openResumableBook(storage);
  try {
    assert.deepEqual(book.resume(), { status: "ready", ordinal: 3 });
  } finally {
    book.close();
  }
  proof(trial);
  assert.deepEqual(await readFile(marker), saved);
  assert.equal((await verifyRecoverySnapshot(storage, catalogDigest)).objects, 2);
  await writeFile(join(trial, "catalog-digest"), "0".repeat(64));
  proof(trial);
  assert.deepEqual(await readFile(marker), saved);
  assert.deepEqual((await readdir(directory)).sort(), ["catalog.sqlite", "objects"]);
  assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 2);
  assert.ok(!(await readdir(live)).some((name) => name.startsWith(".vitrine-resume")));
  console.log(
    "PASS Electron persisted page 3 across two processes, skipped a linked gap and refused an existing marker, live catalog, backup, alias, duplicate, changed image and damaged receipt.",
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
