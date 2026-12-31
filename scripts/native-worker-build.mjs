import { fileURLToPath } from "node:url";
import { build } from "vite";

export async function buildWorkerBundle(app, desktop = false) {
  // Keep Node built-ins and top-level await in both modules. A web-root
  // worker URL or a source .ts dependency breaks after moving the bundle.
  const external = [/^node:/, "electron"];
  const entry = desktop ? "desktop-transfer-host.mjs" : "native-import.mjs";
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
        entry: fileURLToPath(new URL(entry, import.meta.url)),
        formats: ["es"],
        fileName: () => (desktop ? "main.mjs" : "native-import.mjs"),
      },
      rolldownOptions: { external, output: { codeSplitting: false } },
    },
  });
}
