// Run from the repository root after npm ci: node scripts/audit-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".audit-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(
    join(dir, "library.css"),
    '@import "../src/styles.css"; @source "../src";',
  );
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./entry.tsx"></script>',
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
    export const gatherPage = async () => { throw new Error("Offline library test"); };
  `,
  );
  await build({
    root,
    build: {
      outDir: join(dir, "dist"),
      rollupOptions: { input: join(dir, "index.html") },
    },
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
  const errors = [];
  async function freshCabinet() {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
    });
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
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
          url.pathname === "/"
            ? join(basename(dir), "index.html")
            : url.pathname,
        ),
      });
    });
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const p = await freshCabinet();
  await p.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 240;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");

      const rows = [];
      for (let j = 1; j <= 2; j++) {
        ctx.fillStyle = j === 1 ? "#558" : "#688";
        ctx.fillRect(0, 0, 240, 360);
        ctx.fillStyle = "white";
        ctx.font = "16px serif";
        ctx.fillText("Page " + j, 20, 55);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve));
        const hash = BufferlessHex(
          await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
        );
        function BufferlessHex(bytes) {
          return Array.from(new Uint8Array(bytes), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("");
        }
        rows.push({
          id: "test-page-" + j,
          shelfId: "s1",
          title: "Chapter 1 image " + j,
          artist: "",
          notes: "",
          tags: [],
          sourcePage: "https://example.org/comic/test-chapter-1/",
          imageUrl: "https://example.org/1/" + j + ".png",
          host: "example.org",
          width: 240,
          height: 360,
          mime: "image/png",
          bytes: blob.size,
          blob,
          sourceDigest: j === 1 ? "0".repeat(64) : hash,
          order: j - 1,
          savedAt: 100 + j,
        });
      }
      const tx = db.transaction(["shelves", "pieces"], "readwrite");
      tx.objectStore("shelves").put({
        id: "s1",
        name: "Ash & Iron",
        createdAt: 1,
      });
      for (const row of rows) tx.objectStore("pieces").put(row);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  });

  const snapshot = () =>
    p.evaluate(async () => {
      const request = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await request(indexedDB.open("vitrine"));
      try {
        const records = await request(
          db.transaction("pieces").objectStore("pieces").getAll(),
        );
        return await Promise.all(
          records.map(async ({ blob, ...record }) => ({
            ...record,
            blobType: blob.type,
            content: Array.from(new Uint8Array(await blob.arrayBuffer())),
          })),
        );
      } finally {
        db.close();
      }
    });
  const before = await snapshot();
  assert.equal(before.length, 2);
  assert.equal(before[0].sourceDigest, "0".repeat(64));
  assert.notEqual(before[1].sourceDigest, before[0].sourceDigest);
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  await button(p, "Cabinet backup").click();
  await button(p, "Verify cabinet").click();
  const dialog = p.getByRole("dialog");
  await dialog
    .getByRole("status")
    .filter({ hasText: "Checked 2 pages" })
    .waitFor();
  const report = await dialog.innerText();
  assert.match(report, /Checksum mismatch/i);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(errors, []);
  console.log(
    "PASS cabinet verification spotted the wrong digest and preserved both IndexedDB entries byte for byte.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
