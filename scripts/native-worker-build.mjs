import { fileURLToPath } from "node:url";
import { build } from "vite";

export async function buildWorkerBundle(app) {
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
}
