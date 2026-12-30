// Run from the repository root after npm ci: node scripts/library-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSeriesExport } from "./series-export.mjs";
import { checkPrintProfiles } from "./print-profiles.mjs";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".library-test-"));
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
    import {toast} from "sonner";
    window.exportMessages = () => toast.getHistory().map(item=>item.title);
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
  async function freshCabinet(profile) {
    const page = profile ? await profile.newPage() : await browser.newPage({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
    });
    page.setDefaultTimeout(10000);
    // Keep the 10 s interaction limit. A new renderer may need longer for startup.
    page.setDefaultNavigationTimeout(30000);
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
  async function snapshot(page) {
    return page.evaluate(async () => {
      const request = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await request(indexedDB.open("vitrine"));
      try {
        const rows = await request(
          db.transaction("pieces").objectStore("pieces").getAll(),
        );
        const shelves = await request(
          db.transaction("shelves").objectStore("shelves").getAll(),
        );
        const pages = await Promise.all(
          rows.map(async (row) => ({
            id: row.id,
            shelfId: row.shelfId,
            title: row.title,
            order: row.order,
            digest: Array.from(
              new Uint8Array(
                await crypto.subtle.digest(
                  "SHA-256",
                  await row.blob.arrayBuffer(),
                ),
              ),
            ),
          })),
        );
        return {
          shelves,
          pages,
          studio: localStorage.getItem("vitrine-studio-v1"),
          exports: JSON.parse(localStorage.getItem("vitrine-export-history-v1") ?? "[]"),
          notes: localStorage.getItem("vitrine-notebook-v1"),
          cover: localStorage.getItem("vitrine-covers"),
          theme: localStorage.getItem("vitrine-theme"),
          progress: JSON.parse(
            localStorage.getItem("vitrine-progress") || "{}",
          ),
        };
      } finally {
        db.close();
      }
    });
  }
  if (process.argv.includes("--long-chapter")) {
    const { longChapter } = await import("./long-chapter.mjs");
    await longChapter(await freshCabinet());
  }
  if (process.env.VITRINE_SPLIT_BENCH) {
    const { splitStudy } = await import("./split-study.mjs");
    const count = Number(process.env.VITRINE_SPLIT_BENCH);
    if (process.argv.includes("--disk-profile")) {
      // Use an isolated persistent profile with the normal disk quota. Never
      // select an existing profile or modify browser storage limits.
      const profile = await chromium.launchPersistentContext(join(dir, "profile"), {
        channel: process.env.VITRINE_BROWSER || "chrome",
        headless: true,
        viewport: { width: 1280, height: 844 },
        acceptDownloads: true,
      });
      try {
        await splitStudy(await freshCabinet(profile), count);
      } finally {
        await profile.close();
      }
    } else {
      await splitStudy(await freshCabinet(), count);
    }
  }
  if (process.env.VITRINE_STUDIO_BENCH) {
    const {studioZip64} = await import("./studio-zip64.mjs");
    await studioZip64(await freshCabinet(),Number(process.env.VITRINE_STUDIO_BENCH));
  }
  await checkSeriesExport(freshCabinet, snapshot);
  await checkPrintProfiles(await freshCabinet());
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
      const names = ["Ash & Iron", "The Blue Orchard", "The Long Crossing"];
      const rows = [];
      for (let s = 1; s <= names.length; s++) {
        for (let n = 1; n <= 8; n++)
          for (let j = 1; j <= 6; j++) {
            const id = [s, n, j].join("-");
            // Distinct dimensions let us check the physical PDF order.
            canvas.width = 240 + j;
            ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s - 1];
            ctx.fillRect(0, 0, canvas.width, 360);
            ctx.fillStyle = "white";
            ctx.fillRect(0, 0, 8, 8);
            ctx.font = "16px serif";
            ctx.fillText(id, 20, 55);
            const blob = await new Promise((r) => canvas.toBlob(r));
            rows.push({
              id,
              shelfId: "s" + s,
              title: "Chapter " + n + " image " + j,
              artist: "",
              notes: "",
              tags: [],
              sourcePage:
                "https://example.org/comic/book" + s + "-chapter-" + n + "/?fixture-ticket=book-private",
              imageUrl: "https://example.org/" + s + "/" + n + "/" + j + ".png?fixture-ticket=page-private#fragment",
              host: "example.org",
              width: canvas.width,
              height: 360,
              mime: "image/png",
              bytes: blob.size,
              blob,
              order: 100000 * n + j,
              savedAt: n * 100 + j,
            });
          }
      }
      const t = db.transaction(["shelves", "pieces"], "readwrite");
      names.forEach((name, index) =>
        t
          .objectStore("shelves")
          .put({ id: "s" + (index + 1), name, createdAt: index + 1 }),
      );
      rows.forEach((row) => t.objectStore("pieces").put(row));
      await new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  });
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  assert.equal(await p.locator(".vt-volume").count(), 3);
  for (const view of ["Gallery view", "List view"]) {
    await button(p, view).click();
    for (const width of [320, 360, 390, 430, 768, 800, 1280]) {
      await p.setViewportSize({ width, height: 844 });
      const dimensions = await p.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        display: getComputedStyle(
          document.querySelector(".vt-chapter .truncate") || document.body,
        ).display,
        labels: Array.from(
          document.querySelectorAll(".vt-chapter .truncate"),
          (el) => [el.clientWidth, el.scrollWidth],
        ),
      }));
      assert.equal(dimensions.scroll, width, view + " overflow at " + width);
      if (view === "List view") {
        assert.equal(dimensions.labels.length, 24);
        assert.ok(
          dimensions.labels.every(([w, full]) => w > 0 && w >= full),
          "Chapter labels clipped at " + width + JSON.stringify(dimensions),
        );
      }
    }
  }
  console.log(
    "PASS gallery and list across seven widths (320 to 1280), all 24 chapter labels visible.",
  );
  await button(p, "Gallery view").click();
  await button(p, "Studio").click();
  await p.getByLabel("Volume title").fill("Volume Zero");
  await button(p, "Add Chapter 1").click();
  await button(p, "Add Chapter 2").click();
  await button(p, "Move Chapter 2 up").click();
  const beforeStudio = await snapshot(p);
  const arrange = "Arrange pages in Chapter 2";
  await p.setViewportSize({width:320,height:720});
  await button(p, arrange).click();
  await button(p, "Page 3, original 3").click();
  assert.ok(await p.locator(".vs-sheet").evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(p, "Earlier").click();
  await button(p, "Page 2, original 3").waitFor();
  await button(p, "Undo").click();
  await button(p, "Page 3, original 3").waitFor();
  await p.getByLabel("Position", { exact:true }).fill("1");
  await button(p, "Move").click();
  await button(p, "Page 1, original 3").waitFor();
  await button(p, "Apply order").click();
  // Native selects can truncate dimensions. Keep a wrapping readout below.
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  const paperPreset = p.getByLabel("PDF paper");
  await paperPreset.selectOption("B6");
  for (const key of ["B6", "Digest", "Trade"]) {
    if (key !== "B6") await paperPreset.press("ArrowDown");
    assert.equal(await paperPreset.inputValue(), key);
    const label = await paperPreset.evaluate((el) => el.selectedOptions[0].text);
    await p.getByRole("region", { name: "PDF settings" }).locator("p").filter({ hasText: label }).waitFor();
    assert(await p.locator(".vs-window").evaluate((sheet) =>
      sheet.scrollWidth <= sheet.clientWidth &&
      [...sheet.querySelectorAll(".vs-print label")].every((el) => el.scrollWidth <= el.clientWidth),
    ));
  }
  await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await paperPreset.selectOption("Letter");
  await p.getByLabel("Orientation").selectOption("landscape");
  await p.getByLabel("Minimum margin").selectOption("15");
  await p.getByText(/Lowest estimated resolution 49 ppi/).waitFor();
  assert.ok(await p.locator(".vs-window").evaluate(el => el.scrollWidth <= el.clientWidth));
  await p.setViewportSize({width:1280,height:844});
  await button(p, arrange).click();
  await button(p, "Library order").click();
  await button(p, "Page 1, original 1").waitFor();
  await button(p, "Cancel").click();
  await button(p, "Save volume").click();
  const orderedIds = [3,1,2,4,5,6].map(j => "1-2-" + j);
  assert.deepEqual(JSON.parse((await snapshot(p)).studio)[0].items[0].pageOrder, orderedIds);
  await p.reload();
  await button(p, "Studio").click();
  await button(p, arrange).click();
  await button(p, "Page 1, original 3").waitFor();
  await button(p, "Cancel").click();
  await button(p, "Save files").click();
  // The picker is stubbed, but the successful destination is a genuine
  // origin-private file in the disposable Chromium profile. A cancelled
  // picker and a failed stream must not mark this volume as exported.
  {
    const previous = await p.evaluate(async () => {
      const directory = await navigator.storage.getDirectory();
      const handle = await directory.getFileHandle("volume.zip", { create: true });
      const state = window.testZip = { picks: 0, writes: 0, aborted: false, closed: false };
      window.showSaveFilePicker = async () => {
        if (++state.picks === 1) throw new DOMException("Cancelled", "AbortError");
        if (state.picks === 2) return {
          async createWritable() {
            const stream = new WritableStream({
              write() {
                if (++state.writes === 2) throw Error("private-fixture/full.zip");
              },
              close() { state.closed = true; },
            });
            // An errored WritableStream no longer invokes its sink's abort
            // handler. Observe the writer's abort attempt on the stream.
            const abort = stream.abort.bind(stream);
            stream.abort = (reason) => {
              state.aborted = true;
              return abort(reason);
            };
            return stream;
          },
        };
        if (state.picks === 3) return {
          async createWritable() {
            const prior = await handle.createWritable();
            await prior.write("existing");
            await prior.close();
            const destination = await handle.createWritable();
            return new WritableStream({
              async write(bytes) {
                await destination.write(bytes);
                if (!window.unblockWrite) await new Promise(resolve => { window.unblockWrite = resolve; });
              },
              async abort() {
                await destination.abort();
                window.zipAborted = true;
              },
              close: () => destination.close(),
            });
          },
        };
        return handle;
      };
      return localStorage.getItem("vitrine-progress");
    });
    await p.evaluate(() => {
      window.showDirectoryPicker = async () => {
        throw new DOMException("private-fixture/folder", "NotAllowedError");
      };
    });
    await button(p, "Choose a folder").click();
    await p.getByText(/Access denied.*browser permissions/).waitFor();
    assert.doesNotMatch(await p.getByRole("dialog").innerText(), /private-fixture/);
    await p.evaluate(() => {
      window.lateFolderWrites = 0;
      window.showDirectoryPicker = async () => ({
        getDirectoryHandle(name) {
          window.expectedFolder = name;
          return new Promise(resolve => {
            window.finishLookup = () => resolve({
              getFileHandle() { window.lateFolderWrites++; },
            });
          });
        },
      });
    });
    await button(p, "Choose a folder").click();
    await p.waitForFunction(() => !!window.finishLookup);
    await button(p, "Cancel folder save").click();
    await p.getByText(/Folder save cancelled.*Partial files may remain/).waitFor();
    await p.getByText(await p.evaluate(() => window.expectedFolder)).waitFor();
    await p.evaluate(() => window.finishLookup());
    assert.deepEqual((await snapshot(p)).exports, []);
    assert.equal(await p.evaluate(() => window.lateFolderWrites), 0);
    console.log("PASS cancelled delayed subfolder creation before release, retained its name and wrote no files.");
    await p.evaluate(() => {
      const read = FileReader.prototype.readAsArrayBuffer;
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        FileReader.prototype.readAsArrayBuffer = read;
        window.finishZipRead = () => new Promise(resolve => {
          this.addEventListener("loadend", () => resolve(), { once: true });
          read.call(this, blob);
        });
      };
    });
    await button(p, "Pack CBZ").click();
    await p.waitForFunction(() => !!window.finishZipRead);
    await button(p, "Cancel packing").click();
    await p.getByText("Packing cancelled.", { exact: true }).waitFor();
    await p.evaluate(() => window.finishZipRead());
    assert.equal(await p.getByRole("link", { name: "Save CBZ" }).count(), 0);
    assert.deepEqual((await snapshot(p)).exports, []);
    console.log("PASS cancelled a stalled CBZ read before release with no download or history.");
    await p.evaluate(() => {
      const read = FileReader.prototype.readAsArrayBuffer;
      FileReader.prototype.readAsArrayBuffer = function () {
        FileReader.prototype.readAsArrayBuffer = read;
        throw new Error("private-fixture/page.png");
      };
    });
    await button(p, "Pack CBZ").click();
    await p.getByText(/Could not pack that CBZ/).waitFor();
    assert.doesNotMatch(await p.getByRole("dialog").innerText(), /private-fixture/);
    assert.deepEqual((await snapshot(p)).exports, []);
    const stream = button(p, "Stream ZIP64");
    await stream.click();
    await p.getByText("ZIP64 save cancelled.", { exact: true }).waitFor();
    assert.deepEqual((await snapshot(p)).progress, beforeStudio.progress);
    await stream.click();
    await p.getByText(/Could not write ZIP64/).waitFor();
    assert.doesNotMatch(await p.getByRole("dialog").innerText(), /private-fixture/);
    assert.deepEqual(await p.evaluate(() => window.testZip), {
      picks: 2, writes: 2, aborted: true, closed: false,
    });
    assert.deepEqual((await snapshot(p)).progress, beforeStudio.progress);
    await stream.click();
    await p.waitForFunction(() => !!window.unblockWrite);
    await button(p, "Cancel ZIP64").click();
    await p.getByText("ZIP64 save cancelled.", { exact: true }).waitFor();
    await p.evaluate(() => window.unblockWrite());
    await p.waitForFunction(() => window.zipAborted);
    assert.equal(await p.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle("volume.zip")).getFile();
      return file.text();
    }), "existing");
    assert.deepEqual((await snapshot(p)).progress, beforeStudio.progress);
    assert.deepEqual((await snapshot(p)).exports, []);
    await stream.click();
    await p.getByText(/Wrote ZIP64/).waitFor();
    await p.waitForFunction(() => localStorage.getItem("vitrine-export-history-v1"));
    const bytes = Buffer.from(await p.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle("volume.zip")).getFile();
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    }));
    // Check both the ZIP64 locator and the directory it addresses, then
    // extract with an independent reader. Validate every payload's CRC.
    const end = bytes.lastIndexOf(Buffer.from([0x50,0x4b,5,6]));
    assert.ok(end >= 20);
    assert.equal(bytes.readUInt32LE(end - 20), 0x07064b50);
    const offset = Number(bytes.readBigUInt64LE(end - 12));
    assert.equal(bytes.readUInt32LE(offset), 0x06064b50);
    const { default: reader } = await import("jszip");
    const { createHash: hash } = await import("node:crypto");
    const archive = await reader.loadAsync(bytes, { checkCRC32: true });
    assert.equal(archive.file(/ComicInfo\.xml$/).length, 2);
    const index = JSON.parse(await archive.file(/manifest\.json$/)[0].async("string"));
    assert.deepEqual(index.chapters.map(ch => ch.number), [2,1]);
    const ids = [...orderedIds, ...[1,2,3,4,5,6].map(n => "1-1-" + n)];
    const records = index.chapters.flatMap(ch => ch.pages);
    assert.equal(records.length, ids.length);
    for (const [i, row] of records.entries()) {
      const original = beforeStudio.pages.find(page => page.id === ids[i]);
      const digest = Buffer.from(original.digest).toString("hex");
      assert.equal(row.sha256, digest);
      assert.equal(hash("sha256").update(await archive.file(row.file).async("nodebuffer")).digest("hex"), digest);
    }
    const current = await snapshot(p);
    assert.deepEqual(current.progress.exported.slice().sort(), ids.slice().sort());
    assert.deepEqual(current.pages, beforeStudio.pages);
    assert.deepEqual(current.exports.map(row=>[row.format,row.outcome]), [["ZIP64","written"]]);
    console.log("PASS private folder, CBZ and ZIP64 errors, picker and mid-write cancellation, failed write abort, OPFS readback, CRC and 12 ordered SHA-256 digests.");
    // Keep the original cancelled-save regression independent of this
    // completed export. Reload to drop picker stubs and cached progress.
    await p.evaluate((saved) => {
      if (saved === null) localStorage.removeItem("vitrine-progress");
      else localStorage.setItem("vitrine-progress", saved);
    }, previous);
    await p.reload();
    await button(p, "Studio").click();
    await button(p, "Save files").click();
  }
  await button(p, "Pack CBZ").click();
  const [cbz] = await Promise.all([
    p.waitForEvent("download"),
    p.getByRole("link", {name: "Save CBZ"}).click(),
  ]);
  const book = join(dir,"Volume-Zero.cbz");
  await cbz.saveAs(book);
  await button(p,"Close save dialog").click();
  const {readFile} = await import("node:fs/promises");
  const {default: JSZip} = await import("jszip");
  const zip = await JSZip.loadAsync(await readFile(book));
  const manifest = JSON.parse(await zip.file(/manifest\.json$/)[0].async("string"));
  const metadataText = async archive => (await Promise.all(
    archive.file(/(manifest\.json|ComicInfo\.xml)$/).map(entry => entry.async("string"))
  )).join("\n");
  assert.equal((await metadataText(zip)).includes("fixture-ticket"), false, "Private addresses reached archive metadata");
  assert.equal((await metadataText(zip)).includes("example.org"), false, "Source addresses included by default");
  assert.deepEqual(manifest.chapters.map(c => c.number),[2,1]);
  assert.ok(manifest.chapters[0].folder.startsWith("0001-"));
  const expected = orderedIds.map(id =>
    Buffer.from(beforeStudio.pages.find(row => row.id === id).digest).toString("hex"));
  const { createHash } = await import("node:crypto");
  assert.deepEqual(manifest.chapters[0].pages.map(row => row.sha256), expected);
  assert.deepEqual(await Promise.all(manifest.chapters[0].pages.map(async row =>
    createHash("sha256").update(await zip.file(row.file).async("nodebuffer")).digest("hex"))), expected);
  assert.deepEqual((await snapshot(p)).pages, beforeStudio.pages);
  const imported = await freshCabinet();
  await imported.locator('input[accept*=".cbz"]').setInputFiles(book);
  await imported.locator(".vt-volume").first().waitFor();
  const loaded = await snapshot(imported);
  assert.equal(loaded.pages.length,12);
  assert.deepEqual(loaded.pages.map(x=>Buffer.from(x.digest).toString("hex")).sort(),
    manifest.chapters.flatMap(ch=>ch.pages.map(page=>page.sha256)).sort());
  await imported.locator(".vt-volume").first().click();
  assert.match(await imported.locator(".vt-chapter").first().innerText(),/Chapter 2/);
  await imported.close();
  console.log("PASS custom Studio order, CBZ export, local reimport and 12 original image digests.");
  await button(p, "Studio").click();
  await button(p, "Arrange pages in Chapter 1").click();
  await button(p, "Page 6, original 6").click();
  await button(p, "Rotate left").click();
  await button(p, "Page 6, original 6, rotated 270 degrees").waitFor();
  await button(p, "Undo").click();
  await button(p, "Rotate right").click();
  await button(p, "Page 6, original 6, rotated 90 degrees").waitFor();
  await p.setViewportSize({width:320,height:720});
  await button(p, "Crop").click();
  await p.getByLabel("Right trim (px)").fill("246");
  assert.ok(await button(p, "Use crop").isDisabled());
  await p.getByLabel("Right trim (px)").fill("6");
  await p.getByLabel("Bottom trim (px)").fill("20");
  await p.getByText("240 × 340 pixels before rotation.").waitFor();
  assert.ok(await p.locator(".vs-crop").evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(p, "Use crop").click();
  await button(p, "Page 6, original 6, rotated 90 degrees, cropped").waitFor();
  await button(p, "Crop").click();
  await button(p, "Reset crop").click();
  await button(p, "Use crop").click();
  await button(p, "Page 6, original 6, rotated 90 degrees").waitFor();
  await button(p, "Undo").click();
  await button(p, "Page 6, original 6, rotated 90 degrees, cropped").waitFor();
  await p.setViewportSize({width:1280,height:844});
  await button(p, "Apply order").click();
  await button(p, "Front and back").click();
  await p.getByLabel(/Front page text/).fill("Volume Zero\nÉdition illustrée");
  await p.getByLabel("front page preview").waitFor();
  await p.getByLabel(/Back page text/).fill("Printed locally");
  await p.getByLabel("back page preview").waitFor();
  await button(p, "Apply text pages").click();
  await p.getByText("2 chapters · 14 pages (including text)").waitFor();
  await button(p, "Save volume").click();
  await p.getByLabel(/Include web addresses/).check();
  await p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const output = await root.getFileHandle("lazy.zip",{create:true});
    const existing = await output.createWritable();
    await existing.write("prior version");
    await existing.close();
    window.showSaveFilePicker = async () => output;
    const encode = HTMLCanvasElement.prototype.toBlob;
    window.encodes = 0;
    HTMLCanvasElement.prototype.toBlob = function(callback,...args) {
      window.encodes++;
      window.finishPage = () => encode.call(this,callback,...args);
    };
    window.restoreEncoder = () => { HTMLCanvasElement.prototype.toBlob = encode; };
  });
  await button(p, "Save files").click();
  await button(p, "Stream ZIP64").waitFor();
  assert.equal(await p.evaluate(()=>window.encodes),0);
  await button(p, "Stream ZIP64").click();
  await p.waitForFunction(()=>!!window.finishPage);
  await button(p, "Cancel ZIP64").click();
  await p.getByText("ZIP64 save cancelled.",{exact:true}).waitFor();
  await p.evaluate(()=>window.finishPage());
  assert.deepEqual(await p.evaluate(async()=>{
    window.restoreEncoder();
    const root=await navigator.storage.getDirectory();
    const file=await (await root.getFileHandle("lazy.zip")).getFile();
    return [window.encodes,await file.text()];
  }),[1,"prior version"]);
  console.log("PASS Studio defers rendering until ZIP64 is selected, aborts during first page and preserves prior file.");
  await button(p, "Pack CBZ").click();
  const [rotated] = await Promise.all([
    p.waitForEvent("download"),
    p.getByRole("link", {name:"Save CBZ"}).click(),
  ]);
  await button(p, "Close save dialog").click();
  const rotationZip = await JSZip.loadAsync(await readFile(await rotated.path()));
  const rotationManifest = JSON.parse(await rotationZip.file(/manifest\.json$/)[0].async("string"));
  const addresses = await metadataText(rotationZip);
  assert.match(addresses,/example\.org/);
  assert.doesNotMatch(addresses,/fixture-ticket|book-private|page-private|#fragment/);
  await button(p, "Studio").click();
  assert.ok(!(await p.getByLabel(/Include web addresses/).isChecked()));
  await button(p, "Close Studio").click();
  console.log("PASS source addresses omitted by default and one-export opt-in strips query and fragment.");
  const matterPages = rotationManifest.chapters.flatMap(ch=>ch.pages);
  assert.equal(matterPages.length,14);
  assert.equal(matterPages[0].generated,"front");
  assert.equal(matterPages[13].generated,"back");
  assert.notEqual(matterPages[0].sha256, matterPages[13].sha256);
  for (const textPage of [matterPages[0],matterPages[13]]) {
    const png = await rotationZip.file(textPage.file).async("nodebuffer");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1600,2400]);
    assert.equal(createHash("sha256").update(png).digest("hex"), textPage.sha256);
    assert.equal(textPage.sourceUrl,"");
  }
  assert.equal(matterPages[1].sha256, expected[0]);
  const derivative = rotationManifest.chapters[1].pages[5];
  assert.deepEqual(derivative.derivative, {
    crop:{width:246,height:360,left:0,top:0,bottom:20,right:6},
    clockwiseDegrees: 90, originalSha256: manifest.chapters[1].pages[5].sha256,
  });
  const output = await rotationZip.file(derivative.file).async("nodebuffer");
  assert.equal(derivative.sha256, createHash("sha256").update(output).digest("hex"));
  assert.deepEqual([derivative.width, derivative.height, derivative.bytes], [340,240,output.length]);
  const corners = await p.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], {type:"image/png"}));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap,0,0);
    bitmap.close();
    return [0,339].map(x=>Array.from(ctx.getImageData(x,0,1,1).data));
  }, Array.from(output));
  assert.deepEqual(corners, [[181,48,29,255],[255,255,255,255]]);
  assert.deepEqual((await snapshot(p)).pages, beforeStudio.pages);
  console.log("PASS reversible crop and rotation, original and derivative SHA-256, rotated CBZ pixel corners and intact library.");
  await p.getByLabel("Appearance").selectOption("midnight");
  await p.reload();
  await p.locator(".vt-volume").first().click();
  assert.equal(await p.locator("html").getAttribute("data-theme"), "midnight");
  await p.locator(".vt-chapter > button[aria-expanded]").first().click();
  await p.locator("button[data-piece]").nth(2).click();
  await button(p, "Set cover").click();
  await p.locator("#search").fill("image 3");
  await button(p, "Read").first().click();
  await p.getByText("3 of 6", { exact: true }).waitFor();
  assert.ok(await p.locator(".vt-masthead").isHidden());
  await button(p, "Notebook").click();
  await p.getByLabel("Page note").fill("Panel composition");
  await button(p, "Save note").click();
  await p.getByText("Note saved.", {exact:true}).waitFor();
  await button(p, "Close notebook").click();
  await button(p, "Library").click();
  await button(p, "Save").first().click();
  await button(p, "Close save dialog").click();
  const state = await snapshot(p);
  assert.equal(state.pages.length, 144);
  assert.match(state.notes,/Panel composition/);
  assert.match(state.studio,/Volume Zero/);
  assert.deepEqual(state.progress.exported, []);
  assert.deepEqual(state.exports.map(row=>[row.format,row.outcome]),
    [["CBZ","requested"], ["CBZ","requested"], ["ZIP64","written"]]);
  assert.equal(state.progress.history[0], "1-1-3");
  assert.equal(JSON.parse(state.cover).s1, "1-1-3");
  console.log(
    "PASS custom cover, page search in full chapter, and cancelling Save without recording exported pages.",
  );
  await button(p, "Cabinet backup").click();
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Download backup").click(),
  ]);
  const backup = join(dir, "roundtrip.vitrine");
  await download.saveAs(backup);
  // Restore must succeed after the originating browser context is gone.
  if (!process.argv.includes("--pdf-batches")) await p.context().close();
  const restored = await freshCabinet();
  // browser-fs-access detects support once at module load.
  const noFilePicker = await restored.addInitScript(() => {
    delete window.showOpenFilePicker;
    delete window.showSaveFilePicker;
  });
  await restored.reload();
  await button(restored, "Cabinet backup").waitFor();
  assert.equal((await snapshot(restored)).pages.length, 0);
  await button(restored, "Cabinet backup").click();
  await restored.locator("input[accept='.vitrine']").setInputFiles(backup);
  // The archive check hashes all 144 images. Keep the normal short
  // interaction deadline for the picker and restore button.
  await restored.getByText(/Verified 144 pages/).waitFor({ timeout: 45000 });
  await button(restored, "Restore into empty cabinet").click();
  await restored.locator(".vt-volume").first().waitFor();
  assert.deepEqual(await snapshot(restored), state);
  assert.equal(
    await restored.locator("html").getAttribute("data-theme"),
    "midnight",
  );
  await button(restored, "Studio").click();
  await button(restored, arrange).click();
  await button(restored, "Page 1, original 3").waitFor();
  await button(restored, "Cancel").click();
  const { PDFDocument } = await import("pdf-lib");
  // Optional external-reader pass. Requires Python 3 with PyMuPDF.
  const checkMuPDF = process.argv.includes("--mupdf");
  async function readStudioPdf(layout) {
    // This wait includes rendering and encoding all 14 sheets. Keep
    // the short interaction timeout on the export button itself.
    const [pdf] = await Promise.all([
      restored.waitForEvent("download", { timeout: 45000 }),
      button(restored, "Export PDF").click(),
    ]);
    if (checkMuPDF) await pdf.saveAs(join(dir, layout + ".pdf"));
    return PDFDocument.load(await readFile(await pdf.path()));
  }
  await restored.setViewportSize({width: 320, height: 240});
  await restored.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  await button(restored, "Check pages").press("Enter");
  await restored.getByLabel("Flag print resolution below").selectOption("200");
  await button(restored, "Run review").press("Enter");
  const summary = restored.getByText(/12 checked · 12 flagged · 12 without checksum verification/);
  await summary.waitFor();
  assert(await summary.evaluate(el => el === document.activeElement && el.getBoundingClientRect().top >= -1));
  await restored.keyboard.press("Tab");
  const findings = restored.getByRole("list", { name: "Page findings" });
  assert(await findings.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el === document.activeElement && rect.top >= -1 && rect.bottom <= innerHeight + 1 &&
      rect.height >= 100 && el.scrollHeight > el.clientHeight && el.firstElementChild.innerText.startsWith("Page 2");
  }), "Flagged artwork must be visible after the generated title page");
  await restored.keyboard.press("PageDown");
  await restored.waitForFunction(el => el.scrollTop > 0, await findings.elementHandle());
  await restored.keyboard.press("Tab");
  assert(await button(restored, "Close review").evaluate(el => el === document.activeElement));
  const [downloadedReview] = await Promise.all([
    restored.waitForEvent("download"),
    button(restored, "Download report").click(),
  ]);
  const reportText = await readFile(await downloadedReview.path(), "utf8");
  assert.doesNotMatch(reportText, /example.org|Volume Zero|Ash & Iron|[a-f0-9]{64}/i);
  const report = JSON.parse(reportText);
  assert.equal(report.minimumPpi, 200);
  assert.deepEqual(report.originals,{colour:12,limitedColour:0,monochrome:0,unsampled:0});
  await restored.getByText(/Original samples · 12 colour/).waitFor();
  assert.ok(report.rows.every(row=>row.originalProfile.tone==="varied" && !row.originalProfile.transparent));
  assert.equal(report.rows[0].page, 2);
  assert.equal(report.rows[0].width, 243);
  assert.equal(report.rows[11].rotation, 90);
  assert.equal(report.rows[11].width, 340);
  assert.ok(report.rows.every(row => row.issues.length === 1 && row.ppi < 200));
  await button(restored, "Close review").click();
  await restored.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
    document.body.style.removeProperty("font-size");
  });
  await restored.setViewportSize({width: 1280, height: 844});
  assert.deepEqual((await snapshot(restored)).pages, state.pages);
  console.log("PASS volume page review, 12 resolution warnings, rotated dimensions and local report without source data.");
  assert.equal(await restored.getByLabel("PDF paper").inputValue(), "Letter");
  assert.equal(await restored.getByLabel("Orientation").inputValue(), "landscape");
  assert.equal(await restored.getByLabel("Minimum margin").inputValue(), "15");
  // Hold the first real text-page encoding so cancellation is deterministic.
  const beforeCancel = await snapshot(restored);
  await restored.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function(callback, ...args) {
      if (this.width === 1600 && this.height === 2400) {
        HTMLCanvasElement.prototype.toBlob = encode;
        window.resumePdfEncoding = () => encode.call(this,callback,...args);
      } else encode.call(this,callback,...args);
    };
  });
  let cancelledDownloads = 0;
  const unexpectedDownload = () => { cancelledDownloads++; };
  restored.on("download",unexpectedDownload);
  await button(restored,"Export PDF").click();
  await restored.waitForFunction(() => !!window.resumePdfEncoding);
  await restored.getByText("0 of 14 pages prepared").waitFor();
  await button(restored,"Cancel PDF export").click();
  await restored.getByText(/Cancelling after this operation/).waitFor();
  await restored.evaluate(() => window.resumePdfEncoding());
  await button(restored,"Cancel PDF export").waitFor({state:"hidden"});
  assert.deepEqual(await snapshot(restored),beforeCancel);
  assert.equal(cancelledDownloads,0);
  restored.off("download",unexpectedDownload);
  console.log("PASS cancellation during PDF encoding with no download, state change or history entry.");
  await button(restored,"Studio").click();
  const printed = await readStudioPdf("letter");
  assert.equal(printed.getPageCount(), 14);
  for (const sheet of printed.getPages())
    assert.deepEqual(sheet.getSize(), { width: 792, height: 612 });
  console.log("PASS Studio Letter landscape preset restored with 15 mm margin and 14 physical sheets.");
  await button(restored, "Studio").click();
  await restored.getByLabel("PDF paper").selectOption("image");
  await button(restored, "Save volume").click();
  const doc = await readStudioPdf("image");
  assert.deepEqual(doc.getPages().map(page => page.getWidth()),
    [1600,243,241,242,244,245,246,241,242,243,244,245,340,1600]);
  assert.equal(doc.getPage(12).getHeight(), 240);
  const {PDFName,PDFDict,PDFArray} = await import("pdf-lib");
  const outlines = doc.catalog.lookup(PDFName.of("Outlines"),PDFDict);
  const firstChapter = outlines.lookup(PDFName.of("First"),PDFDict);
  assert.equal(firstChapter.lookup(PDFName.of("Dest"),PDFArray).get(0), doc.getPage(1).ref);
  assert.equal(firstChapter.lookup(PDFName.of("Next"),PDFDict).lookup(PDFName.of("Dest"),PDFArray).get(0), doc.getPage(7).ref);
  console.log("PASS front and back PNG readback, 14-page restored PDF and shifted outline destinations.");
  console.log("PASS mobile contact sheet, undo, cancel, saved placements, CBZ byte order, fresh restore and PDF page order.");
  // Change just one placement in a test copy. Never silently omit the
  // new page or publish the custom sequence against the wrong inventory.
  await restored.evaluate(() => {
    const projects = JSON.parse(localStorage.getItem("vitrine-studio-v1"));
    projects[0].items[0].pageOrder[0] = "missing-page";
    localStorage.setItem("vitrine-studio-v1", JSON.stringify(projects));
  });
  await button(restored, "Studio").click();
  await restored.getByText("Review order", { exact: true }).waitFor();
  assert.ok(await button(restored, "Save files").isDisabled());
  assert.ok(await button(restored, "Export PDF").isDisabled());
  await button(restored, arrange).click();
  await button(restored, "Apply order").click();
  assert.ok(await button(restored, "Export PDF").isEnabled());
  await button(restored, "Save volume").click();
  assert.equal(JSON.parse((await snapshot(restored)).studio)[0].items[0].pageOrder, undefined);
  await button(restored, "Export history").click();
  const history = restored.getByRole("list", {name:"Recent exports"});
  await history.getByText(/PDF.*Download requested/).first().waitFor();
  assert.equal(await history.getByRole("listitem").count(), 5);
  assert.equal(await history.getByText(/Direct write completed/).count(), 1);
  restored.once("dialog", dialog => dialog.accept());
  await button(restored, "Clear history").click();
  await restored.getByText("No exports recorded.").waitFor();
  assert.deepEqual((await snapshot(restored)).pages, state.pages);
  await button(restored, "Close history").click();
  console.log("PASS output history distinguishes ZIP64 completion from browser requests, skips failures, restores and clears.");
  await button(restored, arrange).click();
  await restored.getByLabel("Join with next").selectOption("rtl");
  await button(restored, "Page 1, original 1, Right side").waitFor();
  await button(restored, "Later").click();
  await restored.getByText("Split the spread before moving its pages apart.").waitFor();
  await button(restored, "Split spread").click();
  await button(restored, "Undo").click();
  await button(restored, "Page 2, original 2, Left side").waitFor();
  await button(restored, "Apply order").click();
  await restored.getByText("2 chapters · 13 pages (including text)").waitFor();
  await button(restored, "Save volume").click();
  await restored.reload();
  await button(restored, "Studio").click();
  await button(restored, "Save files").click();
  await button(restored, "Pack CBZ").click();
  const [pairCbz] = await Promise.all([
    restored.waitForEvent("download"),
    restored.getByRole("link", {name:"Save CBZ"}).click(),
  ]);
  await button(restored, "Close save dialog").click();
  if (checkMuPDF) await pairCbz.saveAs(join(dir, "spread.cbz"));
  const spreadZip = await JSZip.loadAsync(await readFile(await pairCbz.path()));
  const paired = JSON.parse(await spreadZip.file(/manifest\.json$/)[0].async("string"));
  const spreadPage = paired.chapters[0].pages[1];
  assert.deepEqual([spreadPage.width,spreadPage.height], [483,360]);
  assert.equal(spreadPage.spread.direction, "rtl");
  assert.deepEqual(spreadPage.spread.sources.map(source => source.sha256),
    ["1-2-1","1-2-2"].map(id => Buffer.from(beforeStudio.pages.find(row => row.id === id).digest).toString("hex")));
  const joinedPng = await spreadZip.file(spreadPage.file).async("nodebuffer");
  assert.equal(spreadPage.sha256, createHash("sha256").update(joinedPng).digest("hex"));
  const seam = await restored.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:"image/png"}));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap,0,0);
    bitmap.close();
    return [0,241,242].map(x=>Array.from(ctx.getImageData(x,0,1,1).data));
  },Array.from(joinedPng));
  assert.deepEqual(seam,[[255,255,255,255],[181,48,29,255],[255,255,255,255]]);
  await button(restored, "Studio").click();
  const joinedPdf = await readStudioPdf("spread");
  assert.equal(joinedPdf.getPageCount(),13);
  assert.equal(joinedPdf.getPage(1).getWidth(),483);
  await button(restored, "Studio").click();
  await button(restored, arrange).click();
  await button(restored, "Split spread").click();
  await button(restored, "Apply order").click();
  await restored.getByText("2 chapters · 14 pages (including text)").waitFor();
  await button(restored, "Save volume").click();
  assert.deepEqual((await snapshot(restored)).pages, state.pages);
  console.log("PASS spread placement, undo, save, 483px RTL CBZ seam and hashes, 13-page PDF and lossless split.");
  await restored.setViewportSize({width:320,height:720});
  await button(restored, arrange).click();
  await button(restored, "Insert or replace").click();
  assert.ok(await restored.locator(".vs-crop").evaluate(el => el.scrollWidth <= el.clientWidth));
  await restored.getByLabel("Source page").fill("5");
  await button(restored, "Replace selected").click();
  await button(restored, "Page 1, replaces 1").waitFor();
  await button(restored, "Insert or replace").click();
  await restored.getByLabel("Source page").fill("5");
  assert.ok(await button(restored, "Insert after").isDisabled());
  await restored.getByLabel("Source page").fill("4");
  await button(restored, "Insert after").click();
  await button(restored, "Page 2, inserted").waitFor();
  await button(restored, "Undo").click();
  await button(restored, "Page 2, original 2").waitFor();
  await button(restored, "Insert or replace").click();
  await restored.getByLabel("Source page").fill("4");
  await button(restored, "Insert after").click();
  await button(restored, "Apply order").click();
  await restored.getByText("2 chapters · 15 pages (including text)").waitFor();
  assert.ok(await button(restored,"Add Chapter 3").isDisabled());
  await restored.getByLabel("PDF paper").selectOption("A5");
  await restored.getByLabel("Duplex binding").selectOption("right");
  await restored.getByLabel("Extra inner margin").selectOption("15");
  assert.ok(await restored.locator(".vs-window").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await button(restored, "Save volume").click();
  await restored.setViewportSize({width:1280,height:844});
  await restored.reload();
  await button(restored, "Studio").click();
  await button(restored, "Save files").click();
  await button(restored, "Pack CBZ").click();
  const [placementCbz] = await Promise.all([
    restored.waitForEvent("download"),
    restored.getByRole("link", {name:"Save CBZ"}).click(),
  ]);
  await button(restored, "Close save dialog").click();
  const placementZip = await JSZip.loadAsync(await readFile(await placementCbz.path()));
  const placed = JSON.parse(await placementZip.file(/manifest\.json$/)[0].async("string"));
  const placedImages = placed.chapters[0].pages.slice(1);
  const placedIds = ["1-3-5","1-3-4","1-2-2","1-2-3","1-2-4","1-2-5","1-2-6"];
  assert.deepEqual(await Promise.all(placedImages.map(async row =>
    createHash("sha256").update(await placementZip.file(row.file).async("nodebuffer")).digest("hex"))),
    placedIds.map(id => Buffer.from(beforeStudio.pages.find(row => row.id === id).digest).toString("hex")));
  await button(restored, "Studio").click();
  await button(restored, arrange).click();
  await button(restored, "Restore original").click();
  await button(restored, "Page 2, inserted").click();
  await button(restored, "Remove insert").click();
  await button(restored, "Apply order").click();
  await restored.getByText("2 chapters · 14 pages (including text)").waitFor();
  assert.ok(await button(restored,"Add Chapter 3").isEnabled());
  await button(restored, "Save volume").click();
  assert.deepEqual((await snapshot(restored)).pages, state.pages);
  console.log("PASS 320px insert, replace, duplicate guard, undo, reload, 7 CBZ hashes, restore original and remove insert.");
  assert.equal(await restored.getByLabel("PDF paper").inputValue(),"A5");
  assert.equal(await restored.getByLabel("Duplex binding").inputValue(),"right");
  assert.equal(await restored.getByLabel("Extra inner margin").inputValue(),"15");
  const duplex = await readStudioPdf("duplex");
  assert.equal(duplex.getPageCount(),14);
  if (checkMuPDF) {
    execFileSync(process.platform === "win32" ? "python" : "python3", [
      join(root, "scripts", "studio-reader.py"), dir,
    ], { stdio: "inherit" });
  }
  for (const sheet of duplex.getPages())
    assert.deepEqual(sheet.getSize(),{width:419.53,height:595.28});
  console.log("PASS 320px A5 settings, right binding and extra 15 mm gutter after reload, 14 physical PDF sheets.");
  await button(restored,"Studio").click();
  await button(restored,"Save files").click();
  const beforeFolder = await snapshot(restored);
  await restored.evaluate(async()=>{
    const directory=await navigator.storage.getDirectory();
    window.showDirectoryPicker=async()=>directory;
    const encode=HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob=function(callback,...args) {
      if(this.width===340 && this.height===240) window.allowFolderPage=()=>encode.call(this,callback,...args);
      else encode.call(this,callback,...args);
    };
    window.restoreEncoding=()=>{HTMLCanvasElement.prototype.toBlob=encode;};
    window.folderInventory=async()=>{
      async function files(dir) {
        const list=[];
        for await (const entry of dir.values()){
          if(entry.kind==="file") list.push(entry.name);
          else list.push(...await files(entry));
        }
        return list;
      }
      const inventory=[];
      for await(const entry of directory.values()){
        if(entry.kind==="directory" && entry.name.startsWith("Vitrine-")) inventory.push(await files(entry));
      }
      return inventory;
    };
  });
  await button(restored,"Choose a folder").click();
  await restored.waitForFunction(()=>!!window.allowFolderPage);
  const stopped = await restored.evaluate(()=>window.folderInventory());
  assert.equal(stopped.length,1);
  assert.equal(stopped[0].length,13);
  await button(restored,"Cancel folder save").click();
  await restored.getByText(/Folder save cancelled.*Partial files may remain/).waitFor();
  await restored.evaluate(()=>window.allowFolderPage());
  assert.deepEqual(await restored.evaluate(()=>window.folderInventory()),stopped);
  assert.deepEqual(await snapshot(restored),beforeFolder);
  await restored.evaluate(()=>{delete window.allowFolderPage;});
  await button(restored,"Pack CBZ").click();
  await restored.waitForFunction(()=>!!window.allowFolderPage);
  await button(restored,"Cancel packing").click();
  await restored.getByText("Packing cancelled.",{exact:true}).waitFor();
  await restored.evaluate(()=>{window.restoreEncoding();window.allowFolderPage();});
  assert.deepEqual(await snapshot(restored),beforeFolder);
  await button(restored,"Choose a folder").click();
  await restored.getByText(/Wrote 17 files into/).waitFor();
  const copied=await restored.evaluate(()=>window.folderInventory());
  assert.deepEqual(copied.map(list=>list.length).sort(),[13,17]);
  assert.equal(copied.flat().filter(name=>name==="manifest.json").length,1);
  const savedFolder=await snapshot(restored);
  assert.deepEqual(savedFolder.pages,state.pages);
  assert.equal(savedFolder.exports[0].format,"Folder");
  assert.equal(savedFolder.exports[0].outcome,"written");
  await button(restored,"Close save dialog").click();
  console.log("PASS folder and CBZ cancellation with partial-file warning, retry to a separate 17-file folder and unchanged originals.");
  await noFilePicker.dispose();
  await restored.reload();
  await restored.locator(".vt-volume").first().waitFor();
  const { checkPdfDestination } = await import("./pdf-destination.mjs");
  await checkPdfDestination(restored, snapshot);
  if (process.argv.includes("--pdf-batches")) {
    const { checkPdfActivation } = await import("./pdf-activation.mjs");
    await checkPdfActivation(restored, snapshot);
    const { checkPdfBatches } = await import("./pdf-batches.mjs");
    await checkPdfBatches(p);
  }
  await button(restored, "Resume").click();
  await restored.getByText("3 of 6", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS real backup download, verification and restore in a clean browser context. All 144 page IDs, order, SHA-256 values, shelves, cover, theme and resume point match.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
