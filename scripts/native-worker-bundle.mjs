// Disposable Linux distribution drill. No Electron installation is required.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { openOfflineBook } from "../src/desktop/offline-book.ts";
import { fixtureCode, withReadOnlyWorkerBundle } from "./electron-bundle.mjs";

const electron = process.argv[2];
if (electron && !isAbsolute(electron)) {
  console.error("Supply an absolute Electron executable path.");
  process.exit(2);
}
const root = await mkdtemp(join(tmpdir(), "vitrine-worker-"));
try {
  const app = join(root, "build");
  const moved = join(root, "移動 App");
  const state = join(root, "Local state");
  const input = join(state, "試験 Pages");
  const chapter = join(input, "Chapter 2");
  await mkdir(chapter, { recursive: true });
  const pages = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
  ].map((text) => Buffer.from(text, "base64"));
  await writeFile(join(chapter, "10.png"), pages[1]);
  await writeFile(join(chapter, "2.png"), pages[0]);

  // Keep Node built-ins and top-level await in both modules. A web-root
  // worker URL or a source .ts dependency breaks after moving the bundle.
  const external = [/^node:/];
  await build({
    base: "./",
    configFile: false,
    publicDir: false,
    logLevel: "error",
    worker: {
      format: "es",
      rolldownOptions: { external, output: { entryFileNames: "copy-worker.mjs" } },
    },
    build: {
      target: "node22",
      outDir: app,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("native-import.mjs", import.meta.url)),
        formats: ["es"],
        fileName: () => "native-import.mjs",
      },
      rolldownOptions: { external, output: { codeSplitting: false } },
    },
  });

  const env = { ...process.env, HOME: state, NODE_NO_WARNINGS: "1" };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const node = { name: "Node", exe: process.execPath, version: process.versions.node, env };
  const runtimes = [node];
  if (electron) {
    const electronEnv = { ...env, ELECTRON_RUN_AS_NODE: "1" };
    const probe = spawnSync(electron, ["-p", "process.versions.electron"], {
      cwd: state,
      timeout: 30000,
      encoding: "utf8",
      env: electronEnv,
    });
    assert.ok(
      probe.status === 0 && /^\d+\.\d+\.\d+$/.test(probe.stdout.trim()),
      "Expected Electron with Node mode enabled.",
    );
    runtimes.push({
      name: "Electron",
      exe: electron,
      version: probe.stdout.trim(),
      env: electronEnv,
    });
  }
  function run(dir, runtime, action, ...args) {
    const result = spawnSync(runtime.exe, [join(dir, "native-import.mjs"), action, ...args], {
      cwd: state,
      timeout: 30000,
      encoding: "utf8",
      env: runtime.env,
    });
    assert.equal(
      result.status,
      0,
      `${runtime.name} ${action} failed (${fixtureCode(result.error?.code)}).`,
    );
    assert.ok(!result.stdout.includes(root) && !result.stderr.includes(root));
    return result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  await withReadOnlyWorkerBundle(app, async (check) => {
    for (const runtime of runtimes) {
      const [stage] = run(app, node, "stage", input, join(state, runtime.name));
      assert.deepEqual(stage, { state: "queued", pages: 2, ignored: 0 });
      await check();
    }
  });
  // An incomplete copy must stop before trying to resume a real queue.
  const payload = join(app, "copy-worker.mjs");
  const outside = join(root, "withheld.mjs");
  await rename(payload, outside);
  await assert.rejects(withReadOnlyWorkerBundle(app, assert.fail), /unexpected.*contents/i);
  await rename(outside, payload);
  await rename(app, moved);
  await withReadOnlyWorkerBundle(moved, async (check) => {
    for (const runtime of runtimes) {
      const rows = run(moved, runtime, "resume", input, join(state, runtime.name));
      assert.equal(rows.at(-1).state, "finished");
      assert.equal(rows.at(-1).saved, 2);
      assert.equal(rows.at(-1).pendingJobs, 0);
      assert.equal(rows.at(-1).pendingPages, 0);
      await check();
    }
    // The resume process and worker have exited. Remove the input and
    // reopen each catalog in a new process before reading the managed bytes.
    await rename(input, input + "-away");
    for (const runtime of runtimes) {
      const catalog = join(state, runtime.name);
      const [report] = run(moved, runtime, "check", catalog);
      assert.equal(report.managedIntact, true);
      assert.equal(report.verified, 2);
      assert.equal(report.pendingPages, 0);
      const book = await openOfflineBook(catalog);
      try {
        assert.equal(book.pages.length, 2);
        for (const [i, image] of pages.entries())
          assert.deepEqual((await book.read(i + 1)).bytes, image);
      } finally {
        book.close();
      }
      await check();
      console.log(
        `PASS ${runtime.name} ${runtime.version} relocated worker and two offline pages.`,
      );
    }
  });
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
