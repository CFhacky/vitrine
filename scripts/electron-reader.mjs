// Run with node scripts/electron-reader.mjs /absolute/path/to/electron
// Disposable Linux host evaluation. Uses an existing Electron executable.
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { fixtureCode, withReadOnlyBundle } from "./electron-bundle.mjs";

const [, , executable, mode, snapshot, expected] = process.argv;
const manual = mode === "--preview";
const session = manual || mode === "--check-snapshot";
if (
  session
    ? process.argv.length !== 6 || !/^[0-9a-f]{64}$/.test(expected)
    : process.argv.length !== 3
) {
  console.error("Use ELECTRON followed by optional --preview or --check-snapshot, a snapshot directory and the saved catalog digest.");
  process.exit(2);
}
if (!executable || !isAbsolute(executable)) {
  console.error("Provide the absolute Electron executable path.");
  process.exit(2);
}
let root;
let step = "setup";
function fail(code) {
  console.error(`Electron ${step} failed (${fixtureCode(code)}).`);
  process.exitCode = 1;
}
try {
  root = await mkdtemp(join(tmpdir(), "vitrine-electron-"));
  const dir = join(root, "app");
  const state = join(root, "state");
  await mkdir(dir);
  await mkdir(state);
  if (session) {
    step = "snapshot verification";
    const { prepareReaderSession } = await import("./reader-session.mjs");
    await prepareReaderSession(snapshot, expected, state);
  }
  step = "bundle";
  for (const [entry, name, format] of [
    ["offline-reader-fixture.jsx", "reader.js", "iife"],
    ["electron-host.mjs", "main.cjs", "cjs"],
  ]) {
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
    <title>Vitrine · Offline preview · Temporary session</title></head><body><main id="app"></main><script src="reader.js"></script></body></html>`,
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
    XDG_CONFIG_HOME: state,
    XDG_CACHE_HOME: state,
    XDG_DATA_HOME: state,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const phases = session ? [manual ? "preview" : "proof"] : ["initial", "restore", "reopen"];
  await withReadOnlyBundle(dir, async (check) => {
    for (const phase of phases) {
      step = phase + " launch";
      const result = spawnSync(
        executable,
        [
          ...(manual ? [] : ["--ozone-platform=headless"]),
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
      if (result.status !== 0 || !result.stdout.includes(session ? "PASS Electron snapshot" : "PASS Electron")) {
        return fail(result.stderr.match(/^Vitrine fixture failure ([A-Z_]+)$/m)?.[1]);
      }
      if (session)
        console.log("Verified snapshot session closed. Progress in this temporary copy is discarded.");
      else console.log(result.stdout.trim());
      if (phase === "initial")
        await rename(join(state, "fixture-catalog"), join(state, "removed-original"));
    }
  });
  if (!session && !process.exitCode)
    console.log("PASS Electron read-only bundle unchanged across three launches.");
} catch (error) {
  if (step === "snapshot verification") {
    console.error("Cannot open this snapshot. Verify the saved digest and managed images, check available temporary space and use Node with type stripping.");
    process.exitCode = 1;
  } else fail(error?.code);
} finally {
  step = "cleanup";
  if (root)
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch((error) =>
      fail(error.code),
    );
}
