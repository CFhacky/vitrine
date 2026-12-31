// Local Linux Electron check. No system notifications or installed service.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
  realpath,
  symlink,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { fixturePng } from "./fixture-png.mjs";

const [, , electron] = process.argv;
const dir = await mkdtemp(join(tmpdir(), "private-transfer-"));
const catalog = join(dir, "private-catalog");
const input = join(dir, "private-input");
const names = ["試験.png", "private-two.png", "duplicate.png"];
const pages = [fixturePng(1), fixturePng(2), fixturePng(1)];
// Substitute a picker link after the launcher preflight, immediately before
// starting the actual Electron process. Its working directory is different.
const dirLink = process.platform === "win32" ? "junction" : undefined;
const swapAtLaunch = `
import cp from "node:child_process";
import { unlinkSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn=cp.spawn;
cp.spawn=function(command,args,options) {
  if (options?.env?.VITRINE_TRANSFER_PLAN) {
    unlinkSync(process.env.selection);
    symlinkSync(process.env.replacement,process.env.selection,process.platform === "win32" ? "junction" : undefined);
  }
  return spawn(command,args,options);
};
syncBuiltinESMExports();`;
function run(
  status,
  expected,
  source = input,
  library = catalog,
  selection,
  replacement,
  mode = "--headless",
) {
  const command = fileURLToPath(new URL("desktop-transfer.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      ...(selection
        ? ["--import", "data:text/javascript," + encodeURIComponent(swapAtLaunch)]
        : []),
      command,
      electron,
      source,
      library,
      mode,
    ],
    {
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, NODE_NO_WARNINGS: "1", selection, replacement },
    },
  );
  assert.ifError(result.error);
  if (mode === "--check-window") assert.match(result.stdout, /Window controls confirmed/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-|試験|\.sqlite|\.png/);
  assert.equal(result.status, status, result.stderr);
  assert.match(result.stdout + result.stderr, expected);
}
try {
  await mkdir(input);
  await mkdir(catalog);
  const db = await openLocalLibrary(catalog, input);
  try {
    for (const [index, name] of names.entries()) await writeFile(join(input, name), pages[index]);
    await db.queueCopy(names);
  } finally {
    db.close();
  }
  run(0, /Stop control confirmed/, input, catalog, undefined, undefined, "--check-stop");
  const paused = await openLocalLibrary(catalog);
  try {
    assert.equal(paused.pendingCopies().length, 1);
    assert.deepEqual(paused.list(), []);
  } finally {
    paused.close();
  }
  console.log("PASS Stop control left staged work pending.");
  const selectedInput = join(dir, "private-picked-input");
  const selectedCatalog = join(dir, "private-picked-catalog");
  // Both replacements are byte-identical, including job and image IDs.
  const otherInput = join(dir, "private-other-input");
  const otherCatalog = join(dir, "private-other-catalog");
  await cp(input, otherInput, { recursive: true });
  await cp(catalog, otherCatalog, { recursive: true });
  await symlink(input, selectedInput, dirLink);
  await symlink(catalog, selectedCatalog, dirLink);
  for (const [selection, original, replacement] of [
    [selectedInput, input, otherInput],
    [selectedCatalog, catalog, otherCatalog],
  ]) {
    run(1, /unconfirmed/, selectedInput, selectedCatalog, selection, replacement);
    assert.equal(await realpath(selection), await realpath(replacement));
    for (const folder of [catalog, otherCatalog]) {
      const pending = await openLocalLibrary(folder);
      try {
        assert.equal(pending.pendingCopies().length, 1);
        assert.deepEqual(pending.list(), []);
        assert.deepEqual(await readdir(join(folder, "objects")), []);
      } finally {
        pending.close();
      }
    }
    await rm(selection);
    await symlink(original, selection, dirLink);
  }
  console.log(
    "PASS changed source and catalog selections refused at Electron startup. Both queues and object folders preserved.",
  );
  await writeFile(join(input, names[1]), fixturePng(3));
  run(1, /unconfirmed/, input, catalog, undefined, undefined, "--check-window");
  await writeFile(join(input, names[1]), pages[1]);
  // POSIX follows a symlink before '..'. Win32 collapses '..' lexically
  // before traversing a junction (same platform rule as native-transfer.test.mjs).
  if (process.platform !== "win32") {
    const shadow = join(dir, "shadow");
    const alternate = join(shadow, "catalog");
    await mkdir(alternate, { recursive: true });
    await symlink(otherInput, join(shadow, "input"), dirLink);
    const decoy = await openLocalLibrary(alternate, otherInput);
    try {
      await decoy.queueCopy(names);
    } finally {
      decoy.close();
    }
    const nested = join(dir, "inner");
    await mkdir(nested);
    await symlink(nested, join(shadow, "jump"), dirLink);
    await symlink(selectedInput, join(dir, "input"), dirLink);
    await symlink(selectedCatalog, join(dir, "catalog"), dirLink);
    const raw = relative(process.cwd(), join(shadow, "jump")) + "/../";
    run(0, /Transfer complete/, raw + "input", raw + "catalog");
    const untouched = await openLocalLibrary(alternate);
    try {
      assert.equal(
        untouched.pendingCopies().length,
        1,
        "Transfer consumed the lexical sibling's queue",
      );
      assert.deepEqual(untouched.list(), []);
    } finally {
      untouched.close();
    }
    console.log(
      "PASS relative symlink followed by .. preserved the sibling catalog and copied the selected source.",
    );
  } else {
    run(0, /Transfer complete/, selectedInput, selectedCatalog);
    console.log("PASS junction-selected input and catalog completed transfer on Windows.");
  }
  run(0, /No queued work/, input, catalog, undefined, undefined, "--check-window");
  await rename(input, input + "-away");
  const offline = await openLocalLibrary(catalog);
  try {
    assert.equal(offline.list().length, 3);
    assert.equal(offline.pendingCopies().length, 0);
    for (const row of offline.list())
      assert.deepEqual(await offline.read(row.revision), pages[names.indexOf(row.name)]);
    const path = join(catalog, "objects", offline.list()[0].digest);
    assert.ok((await readFile(path)).length);
    await writeFile(path, "changed");
  } finally {
    offline.close();
  }
  await rename(input + "-away", input);
  run(1, /unconfirmed/);
  console.log(
    "PASS closed status window, failed input, retry, duplicate bytes, empty queue and damaged object in four more offline Electron launches.",
  );
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}
