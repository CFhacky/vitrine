// Run with node scripts/electron-reader.mjs /absolute/path/to/electron
// Disposable Linux host evaluation. Uses an existing Electron executable.
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { readTrial } from "./reader-trial-root.mjs";
import { trackReaderStage } from "./reader-stage.mjs";
import { fixtureCode, withReadOnlyBundle } from "./electron-bundle.mjs";

const [, , executable, mode, snapshot, expected] = process.argv;
const trial = mode === "--trial" || mode === "--check-trial";
const manual = mode === "--preview" || mode === "--trial";
const session = trial || manual || mode === "--check-snapshot";
if (
  trial
    ? process.argv.length !== 5
    : session
      ? process.argv.length !== 6 || !/^[0-9a-f]{64}$/.test(expected)
      : process.argv.length !== 3
) {
  console.error(
    "Use ELECTRON followed by optional --preview or --check-snapshot, a snapshot directory and the saved catalog digest, or --trial and a working directory.",
  );
  process.exit(2);
}
if (!executable || !isAbsolute(executable)) {
  console.error("Provide the absolute Electron executable path.");
  process.exit(2);
}
const control = new AbortController();
const stop = () => control.abort();
const track = session && process.platform === "linux";
let stage;
let root;
let step = "setup";
function fail(code) {
  if (session && step === "cleanup")
    console.error(
      "A private temporary copy may remain. Check your temporary folder after closing the reader.",
    );
  else if (session && (code === "ENOSPC" || code === "EDQUOT"))
    console.error("Not enough temporary storage. Free space and try again.");
  else if (trial)
    console.error("Trial unavailable. Check the initialized copy and keep your backup separate.");
  else if (session && step === "setup")
    console.error(
      "Cannot open this snapshot. Check the saved digest, managed images and temporary location.",
    );
  console.error(`Electron ${step} failed (${fixtureCode(code)}).`);
  process.exitCode = 1;
}
try {
  if (session) {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
  const initialized = trial ? await readTrial(snapshot) : null;
  const reader = session ? await import("./reader-session.mjs") : null;
  const parent = reader ? await reader.readerTemporaryRoot(snapshot, tmpdir()) : tmpdir();
  root = await mkdtemp(join(parent, "vitrine-electron-"));
  if (track) {
    stage = await trackReaderStage(root);
    if (manual) console.log("Temporary staging ID " + basename(root));
  }
  const dir = join(root, "app");
  const state = join(root, "state");
  await mkdir(dir);
  await mkdir(state);
  if (reader && !trial)
    await reader.prepareReaderSession(snapshot, expected, state, control.signal);
  await stage?.ready();
  step = "build";
  for (const [entry, name, format] of [
    ["offline-reader-fixture.jsx", "reader.js", "iife"],
    ["electron-host.mjs", "main.cjs", "cjs"],
  ]) {
    control.signal.throwIfAborted();
    const host = format === "cjs";
    await build({
      configFile: false,
      publicDir: false,
      logLevel: "error",
      plugins: host ? [] : [react()],
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: {
        outDir: dir,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL(entry, import.meta.url)),
          name: "mount",
          formats: [format],
          fileName: () => name,
        },
        rollupOptions: { external: host ? [/^node:/, "electron"] : [] },
      },
    });
  }
  await writeFile(
    join(dir, "index.html"),
    `<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src blob:">
    <title>Vitrine · Offline preview · ${trial ? "Persistent trial" : "Temporary session"}</title></head><body><main id="app"></main><script src="reader.js"></script></body></html>`,
  );
  await writeFile(
    join(dir, "preload.cjs"),
    `
    const {contextBridge, ipcRenderer} = require("electron");
    contextBridge.exposeInMainWorld("closeReaderSession", () => ipcRenderer.send("closeReader"));
    const snapshot = ipcRenderer.sendSync("snapshot");
    contextBridge.exposeInMainWorld("fixturePages", snapshot.pages);
    contextBridge.exposeInMainWorld("fixtureStart", snapshot.start);
    contextBridge.exposeInMainWorld("fixtureReadOnly", snapshot.readOnly);
    contextBridge.exposeInMainWorld("fixtureShown", (...args) => {
      if (args.length === 1 && Number.isSafeInteger(args[0])) return ipcRenderer.invoke("shown", args[0]);
      return false;
    });
    contextBridge.exposeInMainWorld("cancelFixtureRead", (...args) => {
      if (!args.length) ipcRenderer.send("cancelRead");
    });
    contextBridge.exposeInMainWorld("readFixturePage", (...args) => args.length === 1 && Number.isSafeInteger(args[0]) ? ipcRenderer.invoke("readPage", args[0]) : null);
  `,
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
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITRINE_ELECTRON_TRIAL;
  delete env.VITRINE_ELECTRON_TRIAL_ID;
  if (initialized) {
    env.VITRINE_ELECTRON_TRIAL = resolve(snapshot);
    env.VITRINE_ELECTRON_TRIAL_ID = initialized.value;
  }
  const phases = trial
    ? manual
      ? ["trial"]
      : ["trial-first", "trial-resume"]
    : session
      ? [manual ? "preview" : "proof"]
      : ["initial", "restore", "reopen"];
  await withReadOnlyBundle(dir, async (check) => {
    for (const phase of phases) {
      control.signal.throwIfAborted();
      step = phase + " launch";
      const result = spawnSync(
        executable,
        [
          ...(manual || process.platform === "win32" ? [] : ["--ozone-platform=headless"]),
          "--disable-gpu",
          "--user-data-dir=" + join(state, "profile-" + phase),
          join(dir, "main.cjs"),
        ],
        {
          cwd: state,
          env: { ...env, VITRINE_ELECTRON_FIXTURE: phase },
          encoding: "utf8",
          timeout: manual ? 0 : 60000,
        },
      );
      await check();
      if (result.error) return fail(result.error.code);
      // A successful runtime may also print profile and source paths. For a
      // user-provided session, forward only a recognized completion line.
      const expectedLine = trial ? "PASS Electron " + phase : "PASS Electron snapshot preview";
      const passed = session
        ? result.stdout.split(/\r?\n/).includes(expectedLine)
        : result.stdout.includes("PASS Electron");
      if (result.status !== 0 || !passed) {
        return fail(result.stderr.match(/^Vitrine fixture failure ([A-Z_]+)$/m)?.[1]);
      }
      if (!session) console.log(result.stdout.trim());
      else if (trial) console.log(expectedLine);
      if (phase === "initial")
        await rename(join(state, "fixture-catalog"), join(state, "removed-original"));
    }
  });
  if (!process.exitCode)
    console.log(
      trial
        ? "Trial closed. Reading progress belongs to the working copy."
        : session
          ? "Verified snapshot session closed. Progress in this temporary copy is discarded."
          : "PASS Electron read-only bundle unchanged across three launches.",
    );
} catch (error) {
  if (control.signal.aborted) {
    console.error("Snapshot preview stopped.");
    process.exitCode = 130;
  } else fail(error?.code);
} finally {
  step = "cleanup";
  if (root && track && !stage) fail();
  else if (root) {
    try {
      await stage?.checkCleanup();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      fail(error.code);
    }
  }
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
