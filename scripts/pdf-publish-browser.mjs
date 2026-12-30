// Run from the repo root after npm ci: node scripts/pdf-publish-browser.mjs [page count] [lazy|array]
// Add --readers for a marked run with Python 3, PyMuPDF and Poppler pdftoppm.
// Synthetic, local browser benchmark. PDF encoder and browser download only.
// Excludes app startup, file imports and any physical printer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { PDFDocument, PDFDict, PDFName } from "pdf-lib";
import { build } from "vite";
import { heap, measure } from "./publish-memory.mjs";

const readers = process.argv.includes("--readers");
const count = Number(process.argv[2] ?? 48);
const mode = process.argv[3] ?? "lazy";
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 500);
assert.ok(["lazy", "array"].includes(mode));
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".pdf-publish-"));
let browser;

try {
  const entry = join(dir, "entry.ts");
  await writeFile(
    entry,
    `
    import {chapterPdf} from "../src/lib/chapter-pdf";
    window.makePdf = async ({count,mode,readers}) => {
      const source = [];
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      canvas.width=768;
      canvas.height=1024;
      for(let n=0;n<count;n++) {
        const gradient=ctx.createLinearGradient(0,0,768,1024);
        gradient.addColorStop(0,"hsl("+n*13+" 62% 32%)");
        gradient.addColorStop(1,"white");
        ctx.fillStyle=gradient;
        ctx.fillRect(0,0,768,1024);
        ctx.fillStyle="black";
        ctx.font="bold 96px serif";
        ctx.fillText(String(n+1),76,422);
        if (readers) {
          // Explicit ordinals at both edges distinguish a repeated, clipped,
          // rotated or reversed page from an intact page of the same size.
          for (let bit = 0; bit < 12; bit++) {
            const set = (0xA00 | (n + 1)) & (1 << bit);
            ctx.fillStyle = set ? "black" : "white";
            ctx.fillRect(bit * 64, 0, 64, 64);
            ctx.fillStyle = set ? "white" : "black";
            ctx.fillRect(bit * 64, 960, 64, 64);
          }
        }
        const image=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
        if (!image) throw Error("Could not encode a test page");
        source.push(image);
      }
      canvas.width = canvas.height = 0;
      async function* inputs() {
        for (const [i,blob] of source.entries())
          yield { bytes:new Uint8Array(await blob.arrayBuffer()),mime:blob.type,chapter:i%12===0?"Chapter "+(i/12+1):undefined };
      }
      if (readers) {
        const stop = new AbortController();
        let requested = 0, closed = false;
        async function* cancelDuringRead() {
          try {
            for (const blob of source) {
              const pending = blob.arrayBuffer();
              if (++requested === Math.min(count, 2)) stop.abort();
              yield {bytes:new Uint8Array(await pending), mime:blob.type};
            }
          } finally {
            closed = true;
          }
        }
        try {
          await chapterPdf(cancelDuringRead(), undefined, { signal:stop.signal });
          throw Error("Cancelled PDF reached serialization");
        } catch (error) {
          if (error.name !== "AbortError" || !closed || requested !== Math.min(count, 2))
            throw error;
        }
      }
      // Start sampling after generating the fixture. Array mode also works
      // on builds that predate support for iterators.
      await window.startSampling();
      const started=performance.now();
      const pages=[];
      if (mode==="array") for await (const page of inputs()) pages.push(page);
      const pdf=await chapterPdf(mode==="array"?pages:inputs(),undefined,{title:"Synthetic study"});
      const elapsedMs=Math.round(performance.now()-started);
      const link=document.createElement("a");
      link.href=URL.createObjectURL(pdf);
      link.download="synthetic-study.pdf";
      link.click();
      return {elapsedMs,inputBytes:source.reduce((n,blob)=>n+blob.size,0),outputBytes:pdf.size};
    };
  `,
  );
  await build({
    root,
    configFile: false,
    logLevel: "error",
    build: {
      outDir: join(dir, "compiled"),
      lib: { entry, formats: ["iife"], name: "PublishStudy", fileName: () => "bundle.js" },
    },
  });
  browser = await chromium.launch({
    headless: true,
    channel: process.env.VITRINE_BROWSER || "chrome",
  });
  const page = await browser.newPage({ acceptDownloads: true });
  await page.route("**/*", (route) => route.abort());
  await page.addScriptTag({ path: join(dir, "compiled", "bundle.js") });
  const browserCdp = await browser.newBrowserCDPSession();
  const renderer = await page.context().newCDPSession(page);
  const samples = [];
  let running = false;
  let polling;
  const heapSamples = [];
  async function poll(read, output) {
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (running) output.push(await read());
    }
  }
  await page.exposeFunction("startSampling", async () => {
    samples.push(await measure(browserCdp));
    heapSamples.push(await heap(renderer));
    running = true;
    // A synchronous encoder can block renderer CDP queries. Poll Linux
    // process PSS independently so those intervals are still sampled.
    polling = Promise.all([
      poll(() => measure(browserCdp), samples),
      poll(() => heap(renderer), heapSamples),
    ]);
  });
  const [download, result] = await Promise.all([
    page.waitForEvent("download", { timeout: 180000 }),
    page.evaluate((options) => window.makePdf(options), { count, mode, readers }),
  ]);
  running = false;
  await polling;
  samples.push(await measure(browserCdp));
  heapSamples.push(await heap(renderer));
  if (readers) {
    console.log("PASS Stop during a pending browser image read closed the source before retry.");
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [join(root, "scripts/check-published-pages.py"), await download.path(), String(count)],
      { stdio: "inherit" },
    );
  }
  const bytes = await readFile(await download.path());
  assert.equal(bytes.length, result.outputBytes);
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), count);
  assert.equal(doc.getTitle(), "Synthetic study");
  assert.ok(doc.catalog.lookup(PDFName.of("Outlines"), PDFDict));
  for (const sheet of doc.getPages())
    assert.deepEqual(sheet.getSize(), { width: 768, height: 1024 });
  const peak = {};
  for (const sample of [...samples, ...heapSamples])
    for (const [key, value] of Object.entries(sample)) peak[key] = Math.max(peak[key] ?? 0, value);
  console.log(
    JSON.stringify({
      browser: browser.version(),
      count,
      mode,
      ...result,
      samples: samples.length,
      heapSamples: heapSamples.length,
      before: { ...samples[0], ...heapSamples[0] },
      sampledPeaks: peak,
      completePssSamples: samples.filter((sample) => "processPssMiB" in sample).length,
    }),
  );
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}
