// Supply a Linux Electron executable. Uses only generated pages and a new catalog.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { fixturePng } from "./fixture-png.mjs";

const root = await mkdtemp(join(tmpdir(), "vitrine-reader-private-"));
try {
  const source = join(root, "input"),
    library = join(root, "catalog");
  await mkdir(source);
  await mkdir(library);
  for (let i = 1; i <= 3; i++) await writeFile(join(source, i + ".png"), fixturePng(i));
  const db = await openLocalLibrary(library, source);
  let snapshot;
  try {
    await db.ingest(["1.png"], "reference");
    await db.ingest(["2.png", "3.png"], "copy");
    snapshot = await db.snapshot(root);
  } finally {
    db.close();
  }
  await rm(source, { recursive: true });
  await rm(library, { recursive: true });
  const { directory, catalogDigest } = snapshot;
  const launcher = fileURLToPath(new URL("electron-reader.mjs", import.meta.url));
  function check(digest, expected) {
    const p = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        launcher,
        process.argv[2],
        "--check-snapshot",
        directory,
        digest,
      ],
      { encoding: "utf8", timeout: 90000, env: { ...process.env, NODE_NO_WARNINGS: "1" } },
    );
    assert.ifError(p.error);
    assert.ok(![directory, digest, "2.png"].some((value) => (p.stdout + p.stderr).includes(value)));
    assert.equal(p.status, expected, p.stderr);
    if (!expected) assert.match(p.stdout, /Verified snapshot session closed/);
    else assert.match(p.stderr, /Cannot open this snapshot/);
  }
  check("0".repeat(64), 1);
  check(catalogDigest, 0);
  assert.deepEqual((await readdir(directory)).sort(), ["catalog.sqlite", "objects"]);
  assert.equal((await verifyRecoverySnapshot(directory, catalogDigest)).objects, 2);
  const objects = join(directory, "objects");
  await writeFile(join(objects, (await readdir(objects))[0]), fixturePng(8));
  check(catalogDigest, 1);
  console.log(
    "PASS detached snapshot rejected a wrong receipt and damaged image, skipped the linked first page, painted a managed page in isolated Electron and closed without changing the backup.",
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
