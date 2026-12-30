// Manual, synthetic import benchmark. Requires Python 3.9+ and Playwright Chromium.
// node scripts/archive-selection-benchmark.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { heap, measure } from "./publish-memory.mjs";

// Python's zipfile writes ZIP64 local headers even for small files when forced.
// The omitted chapter compresses cheaply. Together they exceed the 256 MiB
// selection limit without needing a multi-gigabyte drive or real artwork.
function makeArchive(file) {
  const source = String.raw`
import hashlib, json, random, struct, sys, zipfile, zlib

rng = random.Random(560)
def num(i):
    return struct.pack(">I", i)

def chunk(name, data):
    return num(len(data)) + name + data + num(zlib.crc32(name + data))

def page(chapter, i):
    header = num(1024) * 2 + bytes((8, 2, 0, 0, 0))
    rows = b"".join(b"\0" + (rng.randbytes(3072) if chapter == 2 else bytes([i]) * 3072)
                    for _ in range(1024))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) +
            chunk(b"IDAT", zlib.compress(rows, level=0)) + chunk(b"IEND", b""))

hashes = {}
with zipfile.ZipFile(sys.argv[1], "x", zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
    for chapter, count in [(1, 72), (2, 24)]:
        for i in range(1, count + 1):
            name = f"Chapter {chapter}/{i}.png"
            data = page(chapter, i)
            with archive.open(name, "w", force_zip64=True) as target:
                target.write(data)
            if chapter == 2:
                hashes["Longbook/" + name] = hashlib.sha256(data).hexdigest()
print(json.dumps(hashes))
`;
  return JSON.parse(
    execFileSync(process.env.PYTHON || "python3", ["-c", source, file], { encoding: "utf8" }),
  );
}
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".book-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/entry.tsx"></script>',
  );
  await writeFile(
    join(dir, "entry.tsx"),
    `
    import "../src/styles.css";
    import * as cabinet from "../src/lib/cabinet-store";
    window.cabinet=cabinet;
    import {createRoot} from "react-dom/client";
    import {CabinetApp} from "../src/components/cabinet/app";
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async () => {throw new Error("No external sources")};
  `,
  );
  await build({
    root: dir,
    logLevel: "error",
    configFile: false,
    plugins: [tailwind(), react()],
    resolve: {
      alias: {
        "@/lib/gather.functions": join(dir, "source.ts"),
        "@": join(root, "src"),
      },
    },
  });
  const file = join(dir, "Longbook.zip");
  const expected = makeArchive(file);
  const { size } = await stat(file);
  browser = await chromium.launch({ channel: "chromium" });
  {
    const errors = [];
    const page = await browser.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(30000);
    // Serve only this build. The test never needs the live network.
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
      )
        return route.abort();
      return route.fulfill({
        path: join(dir, "dist", url.pathname === "/" ? "index.html" : url.pathname),
      });
    });
    await page.goto(origin);
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.locator('input[accept*=".cbz"]').first().waitFor({ state: "attached" });
    if (!(await button("Large ZIP").isVisible())) await button("Add titles").click();
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser"),
      button("Large ZIP").click(),
    ]);
    const cdp = await browser.newBrowserCDPSession();
    const renderer = await page.context().newCDPSession(page);
    const samples = [{ ...(await measure(cdp)), ...(await heap(renderer)) }];
    let run = true;
    const sampler = (async () => {
      while (run) {
        try {
          samples.push({ ...(await measure(cdp)), ...(await heap(renderer)) });
        } catch {
          /* Renderer may be unavailable during reload. */
        }
        await new Promise((r) => setTimeout(r, 60));
      }
    })();

    try {
      const start = performance.now();
      await picker.setFiles(file);
      const panel = page.getByRole("dialog");
      await panel.getByRole("checkbox").first().waitFor();
      assert.equal(await button("Import selected").isDisabled(), true);
      await panel.getByRole("checkbox").first().uncheck();
      await button("Preview Longbook/Chapter 2").click();
      await panel.getByAltText("Preview of 1.png").evaluate((img) => img.decode());
      await button("Import selected").click();
      await button("Done").click();
      await page.reload();
      await page.locator(".vt-volume").first().waitFor();
      const ms = Math.round(performance.now() - start);
      run = false;
      await sampler;
      console.log({
        archiveBytes: size,
        ms,
        initial: samples[0],
        peak: Object.fromEntries(
          Object.keys(samples[0]).map((k) => [k, Math.max(...samples.map((s) => s[k] || 0))]),
        ),
        samples: samples.length,
      });
      const results = await page.evaluate(async () => {
        const c = window.cabinet;
        const pages = c
          .getCabinetSnapshot()
          .pieces.slice()
          .sort((a, b) => a.order - b.order);
        const output = [];
        for (const row of pages) {
          const bytes = await c.pieceBlob(row.id).arrayBuffer();
          const digest = Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("");
          output.push([row.notes, row.sourceDigest, digest]);
        }
        return output;
      });
      assert.deepEqual(
        results,
        Object.entries(expected).map(([key, val]) => [key, val, val]),
      );
      assert.deepEqual(errors, []);
      console.log("PASS selective import of 24 out of 96 PNGs, order and SHA-256 after reload.");
    } finally {
      run = false;
      await sampler;
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
