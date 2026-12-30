// node --experimental-strip-types --test scripts/native-transfer.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";
import { TRANSFER_POSITION_KEY } from "../src/lib/backup-preferences.ts";
import { decodeBackup } from "../src/lib/backup.ts";

const command = fileURLToPath(new URL("native-import.mjs", import.meta.url));
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);

// Instrument only the transfer child. Keep the real open, write, sync,
// read and hard link so file identity and replacement checks are exercised.
const probe = `
import { syncBuiltinESMExports } from "node:module";
import { unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { basename } from "node:path";
const { open, link } = fs;
const mode = process.env.VITRINE_TEST_MODE;
const fixed = 1600000000;
let destination;
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  if (!basename(path).startsWith(".vitrine-export-")) return handle;
  if (mode === "stat") {
    handle.stat = async () => { throw Object.assign(Error("private-read-error"), { code: "EIO" }); };
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); await fs.writeFile(path + ".closed", "closed"); };
  }
  if (mode === "coarse") {
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { await sync(); await fs.utimes(path, fixed, fixed); };
  }
  const stream = handle.createReadStream.bind(handle);
  handle.createReadStream = (options) => {
    const reader = stream(options);
    if (destination && mode === "stop") reader.once("data", () => process.emit("SIGINT"));
    if (destination && mode === "swap") reader.once("end", () => {
      unlinkSync(destination);
      writeFileSync(destination, "peer", { flag: "wx" });
    });
    return reader;
  };
  return handle;
};
fs.link = async (from, to) => {
  if (mode === "coarse") {
    // Simulate another write inside a filesystem's timestamp granularity.
    const data = await fs.readFile(from);
    data[data.length - 1] ^= 1;
    await fs.writeFile(from, data);
    await fs.utimes(from, fixed, fixed);
  }
  await link(from, to);
  destination = to;
};
syncBuiltinESMExports();
`;

test("native transfers verify the published handle and preserve foreign replacements", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-transfer-test-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(root, "private-input");
  const catalog = join(root, "private-catalog");
  const hook = join(root, "fault.mjs");
  await writeFile(hook, probe);
  await mkdir(input);
  await writeFile(join(input, "a.png"), png);

  function run(mode, status, ...args) {
    const preload = mode ? ["--import", pathToFileURL(hook).href] : [];
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", ...preload, command, ...args],
      {
        timeout: 30000,
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1", VITRINE_TEST_MODE: mode },
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, status, mode + ": " + child.stderr);
    assert.doesNotMatch(child.stdout + child.stderr, /private-|\.png|\.sqlite/);
    if (status !== 0) assert.equal(child.stdout, "");
    return child.stderr;
  }
  run("", 0, "stage", input, catalog);
  run("", 0, "resume", input, catalog);
  const db = await openLocalLibrary(catalog);
  let saved;
  try {
    saved = await db.snapshot(root);
  } finally {
    db.close();
  }
  const book = await openResumableBook(catalog);
  try {
    await book.read(1);
    book.remember(1);
  } finally {
    book.close();
  }
  const objects = join(saved.directory, "objects");
  run("", 1, "transfer-position", catalog, join(objects, "private-copy.vitrine"), "Book");
  run("", 1, "stage", input, join(objects, "private-catalog"));
  const positioned = join(root, "position.vitrine");
  run("", 0, "transfer-position", catalog, positioned, "Book");
  const copy = await decodeBackup(new Blob([await readFile(positioned)]));
  assert.deepEqual(JSON.parse(copy.preferences[TRANSFER_POSITION_KEY]).history, [copy.pages[0].id]);
  assert.equal((await verifyRecoverySnapshot(saved.directory, saved.catalogDigest)).objects, 1);
  for (const mode of ["coarse", "stop", "swap", "stat"]) {
    const output = join(root, mode);
    await mkdir(output);
    const file = join(output, "private-export.vitrine");
    const message = run(mode, mode === "stop" ? 130 : 1, "transfer", catalog, file, "Book");
    const names = await readdir(output);
    if (mode === "swap") {
      assert.deepEqual(names, ["private-export.vitrine"]);
      assert.equal(await readFile(file, "utf8"), "peer");
    } else if (mode === "stat") {
      // Without an established identity, preserve the staging path.
      assert.equal(names.length, 2);
      const pending = names.find(
        (name) => name.startsWith(".vitrine-export-") && !name.endsWith(".closed"),
      );
      assert.ok(pending);
      assert.equal(await readFile(join(output, pending + ".closed"), "utf8"), "closed");
    } else {
      assert.deepEqual(names, []);
      assert.match(message, mode === "stop" ? /stopped/i : /changed during publication/i);
    }
  }
  const retry = join(root, "retry.vitrine");
  run("", 0, "transfer", catalog, retry, "Book");
  const restored = await decodeBackup(new Blob([await readFile(retry)]));
  assert.equal(restored.pages.length, 1);
  assert.deepEqual(Buffer.from(await restored.pages[0].blob.arrayBuffer()), png);
});
