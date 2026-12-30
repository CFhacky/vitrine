// Run with node scripts/journal-retention.mjs on Playwright WebKit.
// Count only the synthetic profile's backing files after the browser exits.
// This detects repeated retention, not secure erasure on physical storage.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webkit } from "playwright";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/import-journal.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const profile = await mkdtemp(join(tmpdir(), "vitrine-held-"));
const origin = "https://vitrine.test/";
const size = 1024 * 1024;
try {
  const context = await webkit.launchPersistentContext(profile);
  try {
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (url === origin)
        return route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
      if (url === origin + "journal.js")
        return route.fulfill({ body: outputText, contentType: "text/javascript" });
      return route.abort();
    });
    const page = await context.newPage();
    await page.goto(origin);
    await page.evaluate(async (size) => {
      const api = await import("/journal.js");
      for (let i = 0; i < 9; i++) {
        const blob = new Blob([new Uint8Array(size).fill(i)]);
        await api.holdPage({ id: "held", input: { blob } });
        if (i === 8) break; // Leave one control so an unknown layout cannot pass.
        await api.replaceImportArchive({ jobs: [], quarantine: [] });
        if ((await api.readImportArchive()).quarantine.length) throw Error("Held row survived");
      }
    }, size);
  } finally {
    await context.close();
  }
  const files = (await readdir(profile, { recursive: true })).filter((name) => name.endsWith(".blob"));
  let bytes = 0;
  for (const file of files) bytes += (await stat(join(profile, file))).size;
  console.log("WebKit retained", files.length, "blob files,", bytes, "bytes");
  assert.ok(bytes >= size, "Could not identify the live WebKit control");
  assert.equal(bytes, size, "Unexpected held files after eight clears");
  console.log("PASS only one live 1 MiB hold remains.");
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
