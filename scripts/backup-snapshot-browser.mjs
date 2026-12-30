// VITRINE_BROWSER=chromium node scripts/backup-snapshot-browser.mjs
// Pause delivery of a completed IndexedDB read, without holding a lock.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const entry = fileURLToPath(new URL("backup-snapshot-fixture.tsx", import.meta.url)).replaceAll(
  "\\",
  "/",
);
const [{ output }] = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  plugins: [
    {
      name: "backup-snapshot-fixture",
      resolveId(id) {
        if (id === entry) return entry;
      },
      load(id) {
        if (id === entry)
          return `
        import { createRoot } from "react-dom/client";
        import { BackupPanel } from "@/components/cabinet/backup-panel";
        import * as cabinet from "@/lib/cabinet-store";
        import * as journal from "@/lib/import-journal";
        import { copyHeldPage } from "@/lib/pdf-retention";
        import { encodeBackup, decodeBackup } from "@/lib/backup";
        window.api = { ...cabinet, ...journal, copyHeldPage, encodeBackup, decodeBackup };
        cabinet.bootCabinet().then(() =>
          createRoot(document.body).render(<BackupPanel held={{}} />)
        );
      `;
      },
    },
  ],
  build: { write: false, lib: { entry, name: "fixture", formats: ["iife"] } },
});
const script = output.find((item) => item.type === "chunk").code;
const origin = "https://vitrine.test/";
const browser = await launchFixtureBrowser();
const errors = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function open(context) {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.route(/^(?!blob:)/, (route) => {
    const url = route.request().url();
    if (url === origin)
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><meta charset="utf-8"><body><script src="/fixture.js"></script>',
      });
    if (url === origin + "fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: script });
    return route.abort();
  });
  await page.goto(origin);
  await button(page, "Cabinet backup").waitFor();
  return page;
}

async function pauseCapture(reader, action, bracket = false) {
  await reader.evaluate((bracket) => {
    delete window.resumeBackup;
    delete window.resumeJournal;
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      const tx = this.transaction;
      if (bracket && tx.db.name === "vitrine-imports" && this.name === "jobs") {
        request.addEventListener("success", () => {
          const done = tx.oncomplete;
          tx.oncomplete = (event) => {
            window.resumeJournal = () => done.call(tx, event);
          };
        });
      }
      if (tx.db.name === "vitrine" && tx.mode === "readonly" && this.name === "pieces") {
        IDBObjectStore.prototype.getAll = getAll;
        request.addEventListener("success", () => {
          const done = tx.oncomplete;
          tx.oncomplete = (event) => {
            window.captured = request.result.map((row) => row.title);
            window.resumeBackup = () => done.call(tx, event);
          };
        });
      }
      return request;
    };
  }, bracket);
  await button(reader, action).click();
  await reader.waitForFunction((b) => !!(b ? window.resumeJournal : window.resumeBackup), bracket);
}

const images = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAgAABAAD7+QY5AAAAABJRU5ErkJggg==",
];
async function run(incremental) {
  const context = await browser.newContext();
  const reader = await open(context);
  await reader.evaluate(async (images) => {
    const input = (title, bytes) => ({
      title,
      tags: [],
      artist: "",
      notes: "",
      host: "",
      imageUrl: "",
      sourcePage: "",
      shelfId: "unsorted",
      mime: "image/png",
      width: 1,
      height: 1,
      blob: new Blob([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], { type: "image/png" }),
    });
    await window.api.addPiece(input("Active", images[0]));
    await window.api.holdPage({
      id: "held",
      rowKey: "review",
      reason: "Review",
      input: input("Held", images[1]),
    });
  }, images);
  const writer = await open(context);
  await button(reader, "Cabinet backup").click();
  const action = incremental ? "Download incremental backup" : "Download backup";
  const selected = (page) => page.getByText("Full backup · baseline.vitrine", { exact: true });
  let baseline;
  if (incremental) {
    // Both images are already in the base. The successful retry must carry
    // the new placement in its manifest without writing either image again.
    const [file] = await Promise.all([
      reader.waitForEvent("download"),
      button(reader, "Download backup").click(),
    ]);
    baseline = {
      name: "baseline.vitrine",
      mimeType: "application/octet-stream",
      buffer: await readFile(await file.path()),
    };
    await reader.getByRole("status").filter({ hasText: "Download requested." }).waitFor();
    await reader.locator("input[accept='.vitrine']").setInputFiles(baseline);
    await selected(reader).waitFor();
    await reader
      .getByRole("status")
      .filter({ hasText: /1 pages? and 1 hidden images?/ })
      .waitFor();
  }
  const downloads = [];
  reader.on("download", (file) => downloads.push(file));
  await pauseCapture(reader, action);
  assert.deepEqual(await reader.evaluate(() => window.captured), ["Active"]);
  await writer.evaluate(async () => {
    const api = window.api;
    const {
      quarantine: [row],
      revisions,
    } = await api.readJournalSnapshot();
    const input = await api.copyHeldPage(row.input);
    await api.confirmHeldPage(row.id, revisions.get(row.id));
    await api.addPiece(input);
    await api.releasePage(row.id, revisions.get(row.id));
  });
  await reader.evaluate(() => window.resumeBackup());
  const status = reader.getByRole("status");
  await status.filter({ hasText: /Backup stopped|Download requested/ }).waitFor();
  assert.match(
    await status.innerText(),
    /Backup stopped because import records or held pages changed/,
  );
  assert.equal(downloads.length, 0);
  if (incremental) assert.ok(await selected(reader).isVisible());

  // This time the journal stays stable. Change just one preference in
  // the other tab after the library transaction has finished.
  const key = incremental ? "vitrine-waiting-v1" : "vitrine-reader:unsorted";
  const value = JSON.stringify(
    incremental ? [{ url: origin + "queue", from: "1", to: "3" }] : { mode: "spread", rtl: true },
  );
  const history = JSON.stringify([
    { title: "Prior export", format: "PDF", count: 1, outcome: "requested", time: 1234 },
  ]);
  // The temporary shelf never existed without this setting. Checking
  // only the values at the two endpoints would export an impossible pair.
  await pauseCapture(reader, action, true);
  const shelf = await writer.evaluate(
    async ([k, v]) => {
      localStorage.setItem(k, v);
      return window.api.addShelf("Transient");
    },
    [key, value],
  );
  await reader.waitForFunction(([k, v]) => localStorage.getItem(k) === v, [key, value]);
  await reader.evaluate(() => window.resumeJournal());
  await reader.waitForFunction(() => !!window.resumeBackup);
  await writer.evaluate(
    async ([id, k]) => {
      await window.api.removeShelf(id);
      localStorage.removeItem(k);
    },
    [shelf.id, key],
  );
  await reader.waitForFunction((k) => localStorage.getItem(k) === null, key);
  await reader.evaluate(() => window.resumeBackup());
  await status.filter({ hasText: /Backup stopped|download requested/i }).waitFor();
  assert.match(
    await status.innerText(),
    /Backup stopped because settings or the import queue changed/,
  );
  assert.equal(downloads.length, 0);
  console.log("PASS", action, "rejected a cross-tab edit reverted during capture.");

  await reader.evaluate((v) => localStorage.setItem("vitrine-export-history-v1", v), history);
  await pauseCapture(reader, action);
  await writer.evaluate(([k, v]) => localStorage.setItem(k, v), [key, value]);
  await reader.waitForFunction(([k, v]) => localStorage.getItem(k) === v, [key, value]);
  await reader.evaluate(() => window.resumeBackup());
  await status
    .filter({ hasText: /Backup stopped because settings or the import queue changed/ })
    .waitFor();
  assert.equal(downloads.length, 0);
  assert.equal(
    await reader.evaluate(() => localStorage.getItem("vitrine-export-history-v1")),
    history,
  );
  if (incremental) assert.ok(await selected(reader).isVisible());

  const [copy] = await Promise.all([
    reader.waitForEvent("download"),
    button(reader, action).click(),
  ]);
  const restored = await open(await browser.newContext());
  await button(restored, "Cabinet backup").click();
  const full = restored.locator("input[accept='.vitrine']");
  if (incremental) {
    const bytes = await readFile(await copy.path());
    assert.equal(bytes.length, 68 + bytes.readUInt32BE(0), "expected a metadata-only delta");
    await full.setInputFiles(baseline);
    await selected(restored).waitFor();
    await restored.locator("input[accept='.vitrine-delta']").setInputFiles(await copy.path());
    await restored
      .getByRole("status")
      .filter({ hasText: "Verified incremental backup." })
      .waitFor();
  } else {
    await full.setInputFiles(await copy.path());
  }
  await Promise.all([
    restored.waitForEvent("load"),
    button(restored, "Restore into empty cabinet").click(),
  ]);
  await button(restored, "Cabinet backup").waitFor();
  const saved = await restored.evaluate(async () => {
    const { pages } = await window.api.readRawCabinet();
    const { quarantine } = await window.api.readImportArchive();
    return {
      images: await Promise.all(
        pages
          .sort((a, b) => a.title.localeCompare(b.title))
          .map(async (row) => [
            row.title,
            btoa(String.fromCharCode(...new Uint8Array(await row.blob.arrayBuffer()))),
          ]),
      ),
      held: quarantine.length,
    };
  });
  assert.deepEqual(saved, {
    images: [
      ["Active", images[0]],
      ["Held", images[1]],
    ],
    held: 0,
  });
  assert.equal(await restored.evaluate((k) => localStorage.getItem(k), key), value);
  assert.equal(
    await restored.evaluate(() => localStorage.getItem("vitrine-export-history-v1")),
    history,
  );
  console.log(
    "PASS",
    action,
    "blocked drift in",
    key,
    "and retry restored the edit and prior history.",
  );
  assert.equal(downloads.length, 1);
  assert.deepEqual(errors, []);
  console.log(
    "PASS",
    action,
    "blocked split snapshot, retry restored both exact images in a clean profile.",
  );
  await restored.context().close();
  await context.close();
}
// Observe a native FileReader while it is LOADING. Exercise the source
// File, not an index or the baseline. The retry must still restore it.
async function cancelFile() {
  const context = await browser.newContext();
  const page = await open(context);
  const results = await page.evaluate(async (images) => {
    const { encodeBackup, decodeBackup } = window.api;
    const file = (png) => new File(
      [Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], "plate.png", { type: "image/png" },
    );
    const copy = (blob) => ({
      shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
      pages: [{
        id: "one", title: "Plate", tags: [], artist: "", notes: "", host: "",
        imageUrl: "", sourcePage: "", shelfId: "unsorted", mime: blob.type,
        width: 1, height: 1, bytes: blob.size, blob, savedAt: 1, order: 0,
      }],
      journal: { jobs: [], quarantine: [] },
      preferences: {},
    });
    const full = await encodeBackup(copy(file(images[0])));
    const source = file(images[1]);
    const results = [];
    for (const base of [undefined, full]) {
      const controller = new AbortController();
      const reason = new Error("Stopped while reading the page");
      const read = FileReader.prototype.readAsArrayBuffer;
      const events = [];
      FileReader.prototype.readAsArrayBuffer = function (part) {
        if (part === source) {
          this.addEventListener("loadstart", () => {
            if (this.readyState === FileReader.LOADING) events.push("loading");
            controller.abort(reason);
          });
          this.addEventListener("abort", () => events.push("abort"));
          this.addEventListener("load", () => events.push("load"));
        }
        return read.call(this, part);
      };
      try {
        await encodeBackup(copy(source), base, { signal: controller.signal });
      } catch (error) {
        if (error !== reason) throw error;
        events.push("cancelled");
      } finally {
        FileReader.prototype.readAsArrayBuffer = read;
      }
      const retry = await encodeBackup(copy(source), base, { signal: new AbortController().signal });
      const restored = await decodeBackup(retry, base);
      const bytes = await restored.pages[0].blob.arrayBuffer();
      results.push([events, btoa(String.fromCharCode(...new Uint8Array(bytes)))]);
    }
    return results;
  }, images);
  await context.close();
  assert.deepEqual(results, [false, true].map(() => [["loading", "abort", "cancelled"], images[1]]));
  assert.deepEqual(errors, []);
  console.log("PASS full and incremental Stop aborted a live page FileReader and retries restored exact PNG bytes.");
}
try {
  await cancelFile();
  if (!process.argv.includes("--file-only")) {
    await run(false);
    await run(true);
  }
} finally {
  await browser.close();
}
