// Run with Node 22.16 --experimental-strip-types and a trusted checkout
// of c2be4666a836e017063022fc1baecd5da998da0a. No old install is needed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

const checkout = process.argv[2];
let guidance = "Pass a checkout of c2be466 containing the native v1 sources.";
const hash = (input) => createHash("sha256").update(input).digest("hex");
let scratch;

async function loadLegacy() {
  const code = join(scratch, "old");
  for (const [file, digest] of [
    [
      "src/desktop/local-library.ts",
      "71586a1281d184eae567973d8b2fa45af02c90760e89bb8e5dd169998aa553d9",
    ],
    ["src/lib/image-probe.ts", "ac1d4551abbeec501c95b5b9cda42cfab747e14d7de8e634f2031bf2e05044bc"],
  ]) {
    // Only these fixed relative module names are safe to print.
    guidance = "Cannot read " + file + ". Check the c2be466 checkout and its permissions.";
    const body = (await readFile(join(checkout, file), "utf8")).replaceAll("\r\n", "\n");
    guidance = "Use the unmodified c2be466 sources. Unexpected contents in " + file + ".";
    assert.equal(hash(body), digest, guidance);
    guidance = "Cannot stage the historical sources. Check temporary storage and permissions.";
    await mkdir(dirname(join(code, file)), { recursive: true });
    await writeFile(join(code, file), body);
  }
  await writeFile(join(code, "package.json"), '{"type":"module"}');
  guidance = "Cannot load the historical sources. Use Node 22.16 with type stripping.";
  return import(pathToFileURL(join(code, "src/desktop/local-library.ts")).href);
}

function version(root) {
  const db = new DatabaseSync(join(root, "catalog.sqlite"), { readOnly: true });
  try {
    return db.prepare("PRAGMA user_version").get().user_version;
  } finally {
    db.close();
  }
}

try {
  assert.ok(checkout, guidance);
  guidance = "Cannot create a temporary rollback folder. Check storage and permissions.";
  scratch = await mkdtemp(join(tmpdir(), "vitrine-native-rollback-"));
  const old = await loadLegacy();
  guidance = "The historical catalog setup failed. Check space and hard-link support.";
  const input = join(scratch, "source");
  const root = join(scratch, "managed");
  const dest = join(scratch, "copies");
  for (const folder of [input, root, dest]) await mkdir(folder);
  const [a, b] = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  ].map((s) => Buffer.from(s, "base64"));
  const name = "第1頁 #1.png";
  const file = join(input, name);
  const link = join(input, "link.png");
  await writeFile(file, a);
  await writeFile(link, a);
  const writer = await old.openLocalLibrary(root, input);
  try {
    await writer.ingest([name], "copy");
    await writeFile(file, b);
    await writer.ingest([name], "copy");
    await writer.ingest(["link.png"], "reference");
  } finally {
    writer.close();
  }
  assert.equal(version(root), 1);

  async function inspect(library, connected = true) {
    try {
      assert.deepEqual(await library.read(1), a);
      assert.deepEqual(await library.read(2), b);
      if (connected) assert.deepEqual(await library.read(3), a);
      else await assert.rejects(library.read(3), /source volume unavailable/i);
      assert.equal(library.list().length, 2);
    } finally {
      library.close();
    }
  }
  guidance = "The detached v1 snapshot or migration check failed.";
  // Preserve a verified detached v1 copy before binding the source.
  const reader = await openLocalLibrary(root);
  let copy;
  try {
    copy = await reader.snapshot(dest);
  } finally {
    reader.close();
  }
  const { directory, catalogDigest } = copy;
  const check = () => verifyRecoverySnapshot(directory, catalogDigest);
  const expected = { revisions: 3, references: 1, queued: 0, objects: 2 };
  assert.deepEqual(await check(), expected);
  assert.equal(version(root), 1);

  await writeFile(link, b);
  await assert.rejects(openLocalLibrary(root, input), /confirm the v1 source/);
  assert.equal(version(root), 1);
  await writeFile(link, a);
  await inspect(await openLocalLibrary(root, input));
  assert.equal(version(root), 2);
  await assert.rejects(old.openLocalLibrary(root, input), /Unsupported desktop catalog version/);
  await inspect(await openLocalLibrary(root, input));

  guidance = "The older build failed the v2 refusal or snapshot verification check.";
  // This v1 build rejects v2 before enabling WAL. Earlier implementations
  // could invalidate a receipt even when refusing the newer schema.
  const current = await openLocalLibrary(root);
  let upgraded;
  try {
    upgraded = await current.snapshot(dest);
  } finally {
    current.close();
  }
  const refused = join(scratch, "refused");
  await cp(upgraded.directory, refused, { recursive: true });
  await assert.rejects(old.openLocalLibrary(refused, input), /Unsupported desktop catalog version/);
  assert.deepEqual(await verifyRecoverySnapshot(refused, upgraded.catalogDigest), expected);

  guidance = "The v1 rollback, receipt or second migration check failed.";
  // Restore to a different directory. Keep the preserved copy detached.
  const restored = join(scratch, "rollback");
  await cp(directory, restored, { recursive: true });
  assert.deepEqual(await verifyRecoverySnapshot(restored, catalogDigest), expected);
  await inspect(await old.openLocalLibrary(restored, join(scratch, "disconnected")), false);
  assert.deepEqual(await verifyRecoverySnapshot(restored, catalogDigest), expected);
  await inspect(await old.openLocalLibrary(restored, input));
  // Reconnecting enables WAL on the working copy even without an import.
  assert.notEqual(hash(await readFile(join(restored, "catalog.sqlite"))), catalogDigest);
  await assert.rejects(
    verifyRecoverySnapshot(restored, catalogDigest),
    /saved digest|recovery files/i,
  );
  console.log(
    "PASS Disconnected v1 reads and v2 refusal kept receipts valid. Reconnecting v1 changed the working copy.",
  );
  assert.equal(version(restored), 1);
  await inspect(await openLocalLibrary(restored, input));
  assert.equal(version(restored), 2);
  assert.deepEqual(await check(), expected);
  assert.deepEqual((await readdir(directory)).sort(), ["catalog.sqlite", "objects"]);
  console.log(
    "PASS Historical SQLite v1, mismatch refused, v2 upgrade, older build refused v2, rollback to fresh v1 and second upgrade. Both managed revisions and one reference survived.",
  );
} catch {
  console.error(guidance);
  process.exitCode = 1;
} finally {
  if (scratch)
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      console.error("Could not remove the temporary rollback folder. Check temporary storage.");
      process.exitCode = 1;
    });
}
