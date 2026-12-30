// Run from the repository root after npm ci: node scripts/book-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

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
    import {createRoot} from "react-dom/client";
    import {CabinetApp} from "../src/components/cabinet/app";
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async ({data}) => ({
      pageUrl:data.url,host:"example.org",siteName:"Test",credit:"",title:"Ash Chapter 1",
      images:Array.from({length:6},(_,i)=>({url:"https://example.org/ash/"+i+".png",alt:"Chapter 1 image "+(i+1),kind:"page"})),follow:[]
    });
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
  browser = await chromium.launch({
    channel: process.env.VITRINE_BROWSER || "chrome",
    headless: true,
  });
  {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(10000);
    // Serve only this build and the synthetic chapter stream. No live network.
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(
          url.pathname === "/" ||
          /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)
        )
      )
        return route.abort();
      return route.fulfill({
        path: join(
          dir,
          "dist",
          url.pathname === "/" ? "index.html" : url.pathname,
        ),
      });
    });
    await page.goto(origin);
    const { default: JSZip } = await import("jszip");
    const zip = new JSZip();
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    for (const item of ["10", "2", "1"])
      zip.file("0001-Chapter-012.5/" + item + ".png", bytes);
    zip.file(
      "0001-Chapter-012.5/ComicInfo.xml",
      "<ComicInfo><Series>Proof &amp; Ink</Series></ComicInfo>",
    );
    const file = {
      name: "proof.cbz",
      mimeType: "application/zip",
      buffer: await zip.generateAsync({
        type: "nodebuffer",
        compression: "DEFLATE",
      }),
    };
    const input = page.locator('input[accept*=".cbz"]');
    await input.setInputFiles(file);
    await page.locator(".vt-volume").first().waitFor();
    assert.match(await page.locator("body").innerText(), /Proof & Ink/);
    await page.reload();
    await page.locator(".vt-volume").first().click();
    await page.locator(".vt-chapter").first().waitFor();
    assert.match(
      await page.locator(".vt-chapter").first().innerText(),
      /Chapter 12\.5/,
    );
    const rows = await page.evaluate(async () => {
      const db = await new Promise((resolve) => {
        const r = indexedDB.open("vitrine");
        r.onsuccess = () => resolve(r.result);
      });
      const rows = await new Promise((resolve) => {
        const r = db.transaction("pieces").objectStore("pieces").getAll();
        r.onsuccess = () => resolve(r.result);
      });
      return Promise.all(
        rows
          .sort((a, b) => a.order - b.order)
          .map(async (p) => [
            p.notes,
            Array.from(new Uint8Array(await p.blob.arrayBuffer())),
          ]),
      );
    });
    assert.deepEqual(
      rows,
      ["1", "2", "10"].map((n) => [
        "0001-Chapter-012.5/" + n + ".png",
        Array.from(bytes),
      ]),
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS Chrome CBZ import, ComicInfo, natural ordering, reload and byte-for-byte verification.",
    );
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
