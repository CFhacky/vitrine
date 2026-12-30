// node scripts/electron-background.mjs /absolute/path/to/electron
// Disposable Linux evaluation. No external paths, notification permission or daemon.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { buildWorkerBundle } from "./native-worker-build.mjs";
import {
  fixtureCode,
  withReadOnlyBackgroundBundle,
  withReadOnlyWorkerBundle,
} from "./electron-bundle.mjs";
import { fixturePng } from "./fixture-png.mjs";

const executable = process.argv[2];
if (process.argv.length !== 3 || !isAbsolute(executable)) {
  console.error("Supply an absolute Electron executable path.");
  process.exit(2);
}

let root;
let step = "setup";
try {
  root = await mkdtemp(join(await realpath(tmpdir()), "vitrine-background-"));
  const app = join(root, "App");
  const tools = join(root, "Worker");
  const state = join(root, "Local state");
  const input = join(state, "試験 Pages");
  await mkdir(app);
  await mkdir(input, { recursive: true });
  for (const i of [1, 2]) await writeFile(join(input, i + ".png"), fixturePng(i));
  await buildWorkerBundle(tools);
  // The utility process stays attached to its parent after a CLI module returns.
  // Exit only after all queued work and its status writes have settled.
  await writeFile(
    join(app, "run.mjs"),
    `
    await import("../Worker/native-import.mjs");
    await new Promise(resolve => process.stdout.write("", resolve));
    process.exit(process.exitCode ?? 0);
  `,
  );
  await copyFile(new URL("electron-background-host.mjs", import.meta.url), join(app, "main.mjs"));
  await writeFile(
    join(app, "index.html"),
    `<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
    <title>Vitrine</title></head><body><main><p role="status"></p></main></body></html>`,
  );
  const env = {
    ...process.env,
    VITRINE_ELECTRON_STATE: state,
    HOME: state,
    APPDATA: state,
    LOCALAPPDATA: state,
    XDG_CONFIG_HOME: state,
    XDG_CACHE_HOME: state,
    XDG_DATA_HOME: state,
    NODE_NO_WARNINGS: "1",
  };
  for (const key of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"]) delete env[key];
  step = "startup";
  await withReadOnlyBackgroundBundle(app, () =>
    withReadOnlyWorkerBundle(tools, async () => {
      const result = spawnSync(
        executable,
        [
          ...(process.platform === "win32" ? [] : ["--ozone-platform=headless"]),
          "--disable-gpu",
          "--user-data-dir=" + join(state, "profile"),
          join(app, "main.mjs"),
        ],
        { cwd: state, env, encoding: "utf8", timeout: 60000 },
      );
      step =
        result.stderr?.match(
          /^Background check failed (stage|pending|interrupt|resume|verify|notice)$/m,
        )?.[1] ?? "startup";
      if (result.error) throw result.error;
      assert.ok(result.status === 0 && result.stdout.trim() === "PASS background transfer");
    }),
  );
} catch (error) {
  console.error(`Electron background check failed during ${step} (${fixtureCode(error?.code)}).`);
  process.exitCode = 1;
} finally {
  if (root)
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {
      console.error("A temporary background fixture may remain.");
      process.exitCode = 1;
    });
}
if (!process.exitCode)
  console.log(
    "PASS Electron recovered an interrupted utility transfer after window close and announced completion only after verifying both offline pages.",
  );
