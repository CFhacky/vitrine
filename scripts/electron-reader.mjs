// Run with node scripts/electron-reader.mjs /absolute/path/to/electron
// Disposable Linux host evaluation. Uses an existing Electron executable.
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { spawnSync } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const [, , executable, mode, snapshot, expected] = process.argv;
const manual = mode === "--preview";
const session = manual || mode === "--check-snapshot";
if (
  session
    ? process.argv.length !== 6 || !/^[0-9a-f]{64}$/.test(expected)
    : process.argv.length !== 3
)
  throw Error(
    "Use ELECTRON followed by optional --preview or --check-snapshot, a snapshot directory and the saved catalog digest.",
  );
if (!executable || !isAbsolute(executable))
  throw Error("Provide the absolute Electron executable path.");
const dir = await mkdtemp(join(tmpdir(), "vitrine-electron-"));
try {
  if (session) {
    try {
      const { prepareReaderSession } = await import("./reader-session.mjs");
      await prepareReaderSession(snapshot, expected, dir);
    } catch {
      throw Error(
        "Cannot open this snapshot. Verify the saved digest and managed images, check available temporary space and use Node with type stripping.",
      );
    }
  }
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
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const phases = session ? [manual ? "preview" : "proof"] : ["initial", "restore", "reopen"];
  for (const phase of phases) {
    const result = spawnSync(
      executable,
      [
        ...(manual ? [] : ["--ozone-platform=headless"]),
        "--disable-gpu",
        "--user-data-dir=" + join(dir, "profile-" + phase),
        join(dir, "main.cjs"),
      ],
      {
        env: { ...env, VITRINE_ELECTRON_FIXTURE: phase },
        encoding: "utf8",
        timeout: manual ? 0 : 60000,
      },
    );
    if (session) {
      if (result.error || result.status !== 0 || !result.stdout.includes("PASS Electron snapshot"))
        throw Error("Snapshot preview failed. Keep the original and check the desktop runtime.");
      console.log(
        "Verified snapshot session closed. Progress in this temporary copy is discarded.",
      );
      continue;
    }
    if (result.error) throw result.error;
    if (result.status !== 0 || !result.stdout.includes("PASS Electron")) {
      throw Error("Electron fixture failed: " + result.stderr.slice(-1600));
    }
    console.log(result.stdout.trim());
    if (phase === "initial")
      await rename(join(dir, "fixture-catalog"), join(dir, "removed-original"));
  }
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
