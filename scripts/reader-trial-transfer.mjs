// Linux synthetic trial through the actual CLI and two headless Electron launches.
// Pass an existing absolute Electron executable, as for reader-trial-check.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { decodeBackup } from "../src/lib/backup.ts";
import { TRANSFER_POSITION_KEY } from "../src/lib/backup-preferences.ts";
import { buildLibrary } from "../src/lib/library.ts";
import { fixturePng } from "./fixture-png.mjs";

const root = await mkdtemp(join(tmpdir(), "vitrine-transfer-trial-"));
const title = "Synthetic Édition";
const paths = ["Chapter 2/1.png", "Chapter 10/1.png", "Chapter 10/2.png"];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function inventory(directory) {
  const contents = new Map();
  for (const file of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (file.isDirectory()) continue;
    assert.ok(file.isFile());
    const path = join(file.parentPath, file.name);
    contents.set(path.slice(directory.length), hash(await readFile(path)));
  }
  return contents;
}
function run(script, args, status = 0) {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", fileURLToPath(new URL(script, import.meta.url)), ...args],
    { encoding: "utf8", timeout: 150000, env: { ...process.env, NODE_NO_WARNINGS: "1" } },
  );
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.ok(![root, title, "Chapter 10", "1.png"].some((value) => output.includes(value)));
  assert.equal(result.status, status, result.stderr);
  return output;
}
const cli = (...args) => JSON.parse(run("./native-import.mjs", args).trim().split("\n").at(-1));
try {
  const input = join(root, "source"),
    live = join(root, "live"),
    trial = join(root, "trial");
  const storage = join(trial, "recovered");
  const marker = join(storage, ".vitrine-resume-v1");
  const detached = join(root, "detached");
  const output = join(root, "output");
  await mkdir(output);
  const ordinary = join(output, "plain.vitrine"),
    saved = join(output, "position.vitrine");
  // Reverse creation order. The first two pages share a basename and every image byte.
  for (const chapter of ["Chapter 10", "Chapter 2"])
    await mkdir(join(input, chapter), { recursive: true });
  const images = [fixturePng(1), fixturePng(1), fixturePng(2)];
  for (const i of [2, 1, 0]) await writeFile(join(input, paths[i]), images[i]);
  assert.equal(cli("stage", input, live).pages, 3);
  assert.equal(cli("resume", input, live).saved, 3);
  const receipt = cli("snapshot", live, root);
  assert.equal(receipt.objects, 2);
  const snapshot = join(root, receipt.folder);
  const original = await inventory(snapshot);
  run("./reader-trial.mjs", [snapshot, receipt.catalogDigest, trial]);
  await rm(input, { recursive: true });
  await rename(snapshot, detached);
  await rename(live, join(root, "offline"));
  const refuse = (path = join(output, "rejected.vitrine"), source = storage) =>
    run("./native-import.mjs", ["transfer-position", source, path, title], 1);
  assert.match(refuse(), /No current reading position/);
  assert.deepEqual(await readdir(output), []);
  const proof = run("./electron-reader.mjs", [process.argv[2], "--check-trial", trial]);
  assert.match(proof, /PASS Electron trial-first/);
  assert.match(proof, /PASS Electron trial-resume/);
  const progress = await readFile(marker);
  const working = await inventory(trial);
  cli("transfer", storage, ordinary, title);
  const plain = await decodeBackup(new Blob([await readFile(ordinary)]));
  assert.deepEqual(Object.keys(plain.preferences), []);
  cli("transfer-position", storage, saved, title);
  const copy = await decodeBackup(new Blob([await readFile(saved)]));
  const pages = copy.pages.sort((a, b) => a.order - b.order);
  assert.deepEqual(
    pages.map((page) => page.notes),
    paths.map((path) => title + "/" + path),
  );
  assert.equal(new Set(pages.map((page) => page.id)).size, 3);
  for (const [index, page] of pages.entries()) {
    assert.equal(page.sourceDigest, hash(images[index]));
    assert.equal(hash(new Uint8Array(await page.blob.arrayBuffer())), hash(images[index]));
  }
  const { chapters } = buildLibrary(pages, copy.shelves, new Set(), "unsorted")[0];
  assert.equal(chapters.length, 2);
  const id = pages[1].id;
  assert.equal(chapters[1].pieces[0].id, id);
  assert.deepEqual(Object.keys(copy.preferences), [TRANSFER_POSITION_KEY]);
  assert.deepEqual(JSON.parse(copy.preferences[TRANSFER_POSITION_KEY]), {
    seen: [id],
    history: [id],
    page: { [chapters[1].key]: id },
  });
  assert.deepEqual(await inventory(trial), working);
  console.log(
    "PASS detached trial, two Electron launches, 3 pages, 2 objects, 2 chapters, only the second duplicate carries progress on request.",
  );
  const exports = await inventory(output);
  assert.match(refuse(saved), /Destination already exists/);
  // A copied progress sidecar must not bind to a different catalog inode, even
  // when the complete catalog, revision and every object are byte-identical.
  const clone = join(root, "clone");
  await cp(storage, clone, { recursive: true });
  assert.match(refuse(undefined, clone), /No current reading position/);
  assert.deepEqual(await inventory(clone), await inventory(storage));
  if (process.getuid() !== 0) {
    await chmod(output, 0o500);
    try {
      refuse();
    } finally {
      await chmod(output, 0o700);
    }
  }
  await writeFile(marker, "unreadable");
  assert.match(refuse(), /No current reading position/);
  assert.equal(await readFile(marker, "utf8"), "unreadable");
  await writeFile(marker, progress);
  const objects = join(storage, "objects");
  const missing = join(objects, (await readdir(objects))[0]);
  await rename(missing, join(root, "held"));
  refuse();
  await rename(join(root, "held"), missing);
  assert.deepEqual(await inventory(output), exports);
  assert.deepEqual(await inventory(trial), working);
  assert.deepEqual(await inventory(detached), original);
  assert.equal((await verifyRecoverySnapshot(detached, receipt.catalogDigest)).objects, 2);
  console.log(
    "PASS missing, copied and unreadable positions, existing destination and missing object refused. Trial, source snapshot and transfers remain identical.",
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
