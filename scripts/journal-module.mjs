import { fileURLToPath } from "node:url";
import { build } from "vite";

// Bundle the real journal and its storage helpers for the isolated origin.
const entry = fileURLToPath(new URL("../src/lib/import-journal.ts", import.meta.url))
  .replaceAll("\\", "/");
const [{ output }] = await build({
  configFile: false,
  logLevel: "error",
  build: { write: false, lib: { entry, formats: ["es"] } },
});
export const outputText = output.find((item) => item.type === "chunk" && item.isEntry).code;
