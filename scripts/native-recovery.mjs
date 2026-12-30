// Use only fresh directories under scratch parents on distinct filesystems.
import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

const [primary, secondary] = process.argv.slice(2);
assert.ok(primary && secondary, "Supply two scratch directories.");
assert.notEqual(
  (await stat(primary)).dev,
  (await stat(secondary)).dev,
  "Supply two scratch directories on different filesystems.",
);
const first = await mkdtemp(join(primary, "vitrine-drill-"));
let second;
try {
  second = await mkdtemp(join(secondary, "vitrine-drill-"));
  const source = join(first, "Source");
  const root = join(first, "Old");
  const disconnected = join(first, "Disconnected");
  for (const path of [source, root]) await mkdir(path);
  const [one, two] = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  ].map((value) => Buffer.from(value, "base64"));
  const name = "頁 1.png";
  for (const path of [name, "linked.png", "queued.png"]) await writeFile(join(source, path), one);
  const writer = await openLocalLibrary(root, source);
  let backup, job;
  try {
    await writer.ingest([name], "copy");
    await writeFile(join(source, name), two);
    await writer.ingest([name], "copy");
    await writer.ingest(["linked.png"], "reference");
    job = await writer.queueCopy(["queued.png"]);
    backup = await writer.snapshot(second);
  } finally {
    writer.close();
  }
  await rename(source, disconnected);
  await rm(root, { recursive: true });
  const expected = { revisions: 3, references: 1, queued: 1, objects: 2 };
  const check = (dir) => verifyRecoverySnapshot(dir, backup.catalogDigest);
  assert.deepEqual(await check(backup.directory), expected);
  // Refuse a torn transfer before SQLite can create any sidecars.
  const torn = join(first, "Torn");
  await cp(backup.directory, torn, { recursive: true });
  const objects = join(torn, "objects");
  await truncate(join(objects, (await readdir(objects))[0]), 1);
  await assert.rejects(check(torn), /missing|damaged/);
  assert.deepEqual((await readdir(torn)).sort(), ["catalog.sqlite", "objects"]);
  const fresh = join(first, "Recovered");
  await cp(backup.directory, fresh, { recursive: true });
  assert.deepEqual(await check(fresh), expected);
  const offline = await openLocalLibrary(fresh);
  try {
    assert.deepEqual(await offline.read(1), one);
    assert.deepEqual(await offline.read(2), two);
    await assert.rejects(offline.read(3));
    assert.ok(offline.hasPendingCopy(job));
  } finally {
    offline.close();
  }
  await rename(disconnected, source);
  const recovered = await openLocalLibrary(fresh, source, "resume");
  try {
    assert.deepEqual(await recovered.read(3), one);
    assert.equal(await recovered.resumeCopy(job), 1);
    assert.deepEqual(recovered.pendingCopies(), []);
    assert.deepEqual(await recovered.read(4), one);
  } finally {
    recovered.close();
  }
  assert.deepEqual(await check(backup.directory), expected);
  assert.deepEqual((await readdir(backup.directory)).sort(), ["catalog.sqlite", "objects"]);
  console.log(
    "PASS two filesystems, rejected torn transfer, read both revisions offline, reconnected one link, resumed one job and reverified the untouched backup.",
  );
} finally {
  if (second) await rm(second, { recursive: true, force: true, maxRetries: 3 });
  await rm(first, { recursive: true, force: true, maxRetries: 3 });
}
