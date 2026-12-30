// node --experimental-strip-types scripts/historical-catalog.mjs
// Requires repository history containing ccd9778 and 4cb5be1. Never use
// an existing catalog. Even a refused older open can change SQLite files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "vitrine-historical-"));
const managed = join(root, "managed");
const input = join(root, "images");
const archive = join(root, "archive");
const first = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);
const second = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  "base64",
);

// Pin both the Git blob and exact source bytes before importing historical
// code. Both implementations depend only on Node and the same image probe.
async function stage(path, blob, digest) {
  const bytes = execFileSync("git", ["cat-file", "blob", blob], { cwd: repo });
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
  const file = join(root, path);
  await writeFile(file, bytes);
  return pathToFileURL(file).href;
}

function schema(directory) {
  const db = new DatabaseSync(join(directory, "catalog.sqlite"), { readOnly: true });
  try {
    return [
      db.prepare("PRAGMA user_version").get().user_version,
      db.prepare("PRAGMA journal_mode").get().journal_mode,
    ];
  } finally {
    db.close();
  }
}

async function check(db, online) {
  assert.deepEqual(
    db.list().map((row) => [row.name, row.revision]),
    [
      ["a.png", 2],
      ["b.png", 3],
    ],
  );
  assert.deepEqual(await db.read(1), first);
  assert.deepEqual(await db.read(2), second);
  if (online) assert.deepEqual(await db.read(3), first);
  else await assert.rejects(db.read(3), /source volume unavailable/i);
}

try {
  for (const path of [managed, input, archive, join(root, "lib"), join(root, "desktop")])
    await mkdir(path);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await stage(
    "lib/image-probe.ts",
    "ccb8ab2c2dfef2601ef91b6d75b4ca6a48830a35",
    "ac1d4551abbeec501c95b5b9cda42cfab747e14d7de8e634f2031bf2e05044bc",
  );
  // ccd97789d8d9ad58db98d395e19f5f2fbab49144, first native writer.
  const v1 = await import(
    await stage(
      "desktop/v1.ts",
      "ff6a5f5d357cf37b25b76dbdd44aa61da6062cbd",
      "09d528f8593133ca009cc2327d86d945ba36df408aab43d6c6cbe220a5be2a53",
    )
  );
  // 4cb5be1485e040f1d91131eac73caf3dff7d58ba, first source-bound writer.
  const v2 = await import(
    await stage(
      "desktop/v2.ts",
      "67bccf243766a56e2aa9da28b16c5c72498a231b",
      "2e2552d34068063fa5fb27c8db0ac2cfe5332506b436dbf1f88e8a7dcf6535f3",
    )
  );
  for (const name of ["a.png", "b.png", "queued.png"]) await writeFile(join(input, name), first);
  const historical = await v1.openLocalLibrary(managed, input);
  try {
    await historical.ingest(["a.png"], "copy");
    await writeFile(join(input, "a.png"), second);
    await historical.ingest(["a.png"], "copy");
    await historical.ingest(["b.png"], "reference");
    await check(historical, true);
  } finally {
    historical.close();
  }
  assert.deepEqual(schema(managed), [1, "wal"]);
  const offline = await openLocalLibrary(managed);
  let preserved;
  try {
    await check(offline, false);
    preserved = await offline.snapshot(archive);
  } finally {
    offline.close();
  }
  assert.deepEqual(schema(preserved.directory), [1, "delete"]);
  await writeFile(join(input, "b.png"), second);
  await assert.rejects(openLocalLibrary(managed, input), /v1 source/i);
  assert.deepEqual(schema(managed), [1, "wal"]);
  await writeFile(join(input, "b.png"), first);
  const current = await openLocalLibrary(managed, input);
  let task, backup;
  try {
    await check(current, true);
    task = await current.queueCopy(["queued.png"]);
    backup = await current.snapshot(archive);
  } finally {
    current.close();
  }
  assert.deepEqual(schema(managed), [2, "wal"]);
  assert.deepEqual(schema(backup.directory), [2, "delete"]);
  console.log(
    "PASS genuine v1 retained two revisions offline, rejected same-size source drift and migrated after retry.",
  );

  // Never try an older writer against the only recovery copy.
  const clone = join(root, "rollback");
  await cp(backup.directory, clone, { recursive: true });
  const legacyReader = await v2.openLocalLibrary(clone);
  try {
    await check(legacyReader, false);
  } finally {
    legacyReader.close();
  }
  const counts = { revisions: 3, references: 1, queued: 1, objects: 2 };
  assert.deepEqual(await verifyRecoverySnapshot(clone, backup.catalogDigest), counts);
  console.log(
    "PASS early v2 read both copies offline without disturbing the detached queue or digest.",
  );
  // The early v2 writer knows nothing about deferred copies. It can
  // legitimately publish a reference while a newer client is offline.
  const olderWriter = join(root, "v2-writer");
  await cp(backup.directory, olderWriter, { recursive: true });
  const writer = await v2.openLocalLibrary(olderWriter, input);
  try {
    await check(writer, true);
    assert.equal(await writer.ingest(["queued.png"], "reference"), 1);
  } finally {
    writer.close();
  }
  const conflict = await openLocalLibrary(olderWriter, input);
  try {
    await assert.rejects(conflict.resumeCopy(task), /queued revision changed/i);
    assert.equal(conflict.hasPendingCopy(task), true);
    assert.equal(conflict.list().find((row) => row.name === "queued.png").mode, "reference");
    assert.deepEqual(await conflict.read(4), first);
  } finally {
    conflict.close();
  }
  console.log(
    "PASS early v2 changed a queued path. Current resume retained both the newer reference and the pending request.",
  );

  await assert.rejects(v1.openLocalLibrary(clone, input), /unsupported desktop catalog version/i);
  assert.deepEqual(schema(clone), [2, "wal"]);
  const changed = await readFile(join(clone, "catalog.sqlite"));
  assert.notEqual(createHash("sha256").update(changed).digest("hex"), backup.catalogDigest);
  await assert.rejects(
    verifyRecoverySnapshot(clone, backup.catalogDigest),
    /saved digest|recovery files/i,
  );
  console.log(
    "LIMIT v1 enabled WAL before refusing v2. Its disposable target no longer matches the recovery digest.",
  );
  const reopened = await openLocalLibrary(clone, input);
  try {
    await check(reopened, true);
    assert.equal(await reopened.resumeCopy(task), 1);
    assert.deepEqual(await reopened.read(4), first);
    assert.deepEqual(reopened.pendingCopies(), []);
  } finally {
    reopened.close();
  }
  assert.deepEqual(await verifyRecoverySnapshot(backup.directory, backup.catalogDigest), counts);
  assert.deepEqual(await verifyRecoverySnapshot(preserved.directory, preserved.catalogDigest), {
    ...counts,
    queued: 0,
  });
  console.log(
    "PASS current client recovered the working copy and resumed its queued image. Both preserved snapshots still verify.",
  );
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
