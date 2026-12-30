// Disposable Linux upgrade and rollback between two v2 worker builds.
// node --experimental-strip-types scripts/worker-update.mjs CHECKOUT [ELECTRON]
// CHECKOUT must contain d01e6d04ac2fecedee55ba800cf97d7da9b11422.
// Uses today's local dependencies and build recipe, never an old install.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { openOfflineBook } from "../src/desktop/offline-book.ts";
import { withReadOnlyWorkerBundle, fixtureCode } from "./electron-bundle.mjs";
import { buildWorkerBundle } from "./native-worker-build.mjs";

const [checkout, electron] = process.argv.slice(2);
let step = "Supply the d01e6d0 checkout and optionally an absolute Electron executable.";
let root;

async function priorBuild(out) {
  // Copy the old importer's transitive sources only. No Vite configuration,
  // plugins, package scripts or dependencies are loaded from the checkout.
  const code = join(root, "prior");
  const desktop =
    "copy-worker local-library object-inventory observer storage-failure transfer watch-folder";
  const library = `audit-storage backup-json backup-preferences backup book-import cabinet-store
    chapter-reference export-history export-issue folder-import image-probe import-journal library
    notebook order page-digest page-rotation page-targets page-text pdf-retention print-layout
    read-later read-part reader-trim series-metadata studio volume-matter volume-placements volume-spreads waiting-imports`;
  const digest = createHash("sha256");
  for (const name of [
    "tsconfig.json",
    "scripts/native-import.mjs",
    ...desktop.split(" ").map((n) => "src/desktop/" + n + ".ts"),
    ...library.split(/\s+/).map((n) => "src/lib/" + n + ".ts"),
  ]) {
    const body = Buffer.from(
      (await readFile(join(checkout, name), "utf8")).replaceAll("\r\n", "\n"),
    );
    digest.update(name + ":" + body.length + ":").update(body);
    const file = join(code, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  assert.equal(
    digest.digest("hex"),
    "86bb9609e0c112c6f4c7bc9e8a86184abd295f0df76589ecdb211eaa6dc9dacf",
  );
  step = "Build the historical worker with current dependencies.";
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(code, "node_modules"),
    "dir",
  );
  await writeFile(join(code, "package.json"), '{"type":"module","sideEffects":false}');
  const recipe = join(code, "scripts/native-worker-build.mjs");
  await cp(new URL("./native-worker-build.mjs", import.meta.url), recipe);
  const old = await import(pathToFileURL(recipe).href);
  await old.buildWorkerBundle(out);
}

try {
  assert.ok(checkout && (!electron || isAbsolute(electron)) && process.argv.length <= 4);
  root = await mkdtemp(join(tmpdir(), "vitrine-update-"));
  const old = join(root, "Prior version");
  const app = join(root, "移動 App");
  const stage = join(root, "build");
  const state = join(root, "User state");
  const input = join(state, "試験 Pages");
  const catalog = join(state, "Upgrade");
  const rollback = join(state, "Rollback");
  const copies = join(state, "Copies");
  step = "Check the d01e6d0 source files.";
  await priorBuild(old);
  step = "Build and relocate the replacement worker.";
  await buildWorkerBundle(stage);
  await rename(stage, app);
  for (const file of ["native-import.mjs", "copy-worker.mjs"]) {
    assert.ok(!(await readFile(join(app, file))).equals(await readFile(join(old, file))));
  }
  await mkdir(input, { recursive: true });
  await mkdir(copies);
  const pages = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  ].map((text) => Buffer.from(text, "base64"));
  for (const [i, bytes] of pages.entries()) await writeFile(join(input, i + ".png"), bytes);
  const env = { ...process.env, HOME: state, NODE_NO_WARNINGS: "1" };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  const options = { env, cwd: state, timeout: 30000, encoding: "utf8" };
  let runtime = "Node " + process.versions.node;
  if (electron) {
    step = "Check Electron with Node mode enabled.";
    env.ELECTRON_RUN_AS_NODE = "1";
    const probe = spawnSync(electron, ["-p", "process.versions.electron"], options);
    assert.ok(probe.status === 0 && /^\d+\.\d+\.\d+$/.test(probe.stdout.trim()));
    runtime = "Electron " + probe.stdout.trim();
  }
  function run(dir, action, args, expected = 0) {
    const result = spawnSync(
      electron || process.execPath,
      [join(dir, "native-import.mjs"), action, ...args],
      options,
    );
    assert.equal(result.status, expected);
    assert.ok(!result.stdout.includes(root) && !result.stderr.includes(root));
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  }

  await withReadOnlyWorkerBundle(old, async (checkOld) => {
    await withReadOnlyWorkerBundle(app, async (checkApp) => {
      step = "Queue two pages and preserve the pre-update snapshot.";
      assert.deepEqual(run(old, "stage", [input, catalog]), {
        state: "queued",
        pages: 2,
        ignored: 0,
      });
      const receipt = run(old, "snapshot", [catalog, copies]);
      assert.equal(receipt.state, "verified");
      const original = join(copies, receipt.folder);
      const verify = async () =>
        assert.deepEqual(await verifyRecoverySnapshot(original, receipt.catalogDigest), {
          revisions: 0,
          references: 0,
          queued: 2,
          objects: 0,
        });
      await verify();
      await checkOld();

      step = "Keep both queued pages when the first upgraded launch lacks a source.";
      const missing = join(input, "1.png");
      await rename(missing, missing + "-away");
      const partial = run(app, "resume", [input, catalog], 1);
      assert.deepEqual([partial.saved, partial.pendingJobs, partial.pendingPages], [0, 1, 2]);
      await checkApp();
      await rename(missing + "-away", missing);

      const trials = [
        [app, catalog],
        [old, rollback],
      ];
      // No older writer touches upgraded data. Recover only into a fresh
      // sibling, retaining the detached snapshot for another retry.
      for (const [dir, target] of trials) {
        step =
          dir === app
            ? "Complete the old queue after upgrade."
            : "Replay the preserved queue on a rollback copy.";
        if (target === rollback) {
          await verify();
          await cp(original, target, { recursive: true, force: false, errorOnExist: true });
          await verifyRecoverySnapshot(target, receipt.catalogDigest);
        }
        const before = run(dir, "check", [target]);
        assert.deepEqual([before.pendingJobs, before.pendingPages, before.verified], [1, 2, 0]);
        const saved = run(dir, "resume", [input, target]);
        assert.deepEqual(
          [saved.state, saved.saved, saved.pendingJobs, saved.pendingPages],
          ["finished", 2, 0, 0],
        );
        await checkApp();
        await checkOld();
      }

      step = "Read each independent copy offline and recheck the original receipt.";
      await rename(input, input + "-away");
      for (const [dir, target] of trials) {
        const report = run(dir, "check", [target]);
        assert.deepEqual(
          [report.managedIntact, report.verified, report.pendingPages],
          [true, 2, 0],
        );
        const book = await openOfflineBook(target);
        try {
          assert.equal(book.pages.length, 2);
          for (const [i, bytes] of pages.entries())
            assert.deepEqual((await book.read(i + 1)).bytes, bytes);
        } finally {
          book.close();
        }
      }
      await verify();
    });
  });
  console.log(
    "PASS " +
      runtime +
      " read-only worker upgrade, missing-source retry, independent rollback and four offline page reads.",
  );
} catch (error) {
  console.error(step, fixtureCode(error?.code));
  process.exitCode = 1;
} finally {
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
