// VITRINE_SPLIT_BENCH=100 node scripts/library-browser.mjs
// Add --stream-pdfs to measure ZIP64 writes to a disposable origin-private file instead.
// Add --python-reader to verify one PDF at a time with Python 3 and PyMuPDF
// (tested with 1.26.6). Set PYTHON to override the python3 executable.
// --disk-profile uses a temporary persistent Chromium profile.
// --quota-retry tests an actual failed overwrite between saves (2–12 chapters,
// --stream-pdfs, same destination, no trace wrapper).
// Add --ten-first to reverse the grouping schedule (ten chapters, one, ten).
// With --stream-pdfs, --fresh-destinations removes each verified OPFS file
// before using a new name. --trace-splits logs live PSS, progress and I/O
// boundaries. Its writable wrapper changes timing, so compare like with like.
// Add --settle-downloads to observe URL revocation without forcing garbage collection.
// Each chapter has ten generated JPEGs. Three consecutive exports use one
// disposable cabinet and the real download flow. No live collection is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { PDFDocument, PDFName } from "pdf-lib";
import { measure } from "./publish-memory.mjs";

async function seed(count) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("vitrine");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const canvas = document.createElement("canvas");
  canvas.width = 768;
  canvas.height = 1024;
  const ctx = canvas.getContext("2d");
  const tex = ctx.createImageData(768, 1024);
  let value = 118;
  for (let i = 0; i < tex.data.length; i += 4) {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    tex.data[i] = tex.data[i + 1] = tex.data[i + 2] = 156 + (value >>> 26);
    tex.data[i + 3] = 255;
  }
  const hashes = [];
  let inputBytes = 0;
  try {
    for (let chapter = 1; chapter <= count; chapter++) {
      const batch = [];
      for (let n = 1; n <= 10; n++) {
        const id = chapter + "-" + n;
        ctx.putImageData(tex, 0, 0);
        ctx.fillStyle = "hsl(" + chapter * 13 + " 65% 30%)";
        ctx.fillRect(24, 24, 720, 610);
        ctx.font = "bold 75px serif";
        ctx.fillStyle = "white";
        ctx.fillText(id, 76, 310);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
        const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        hashes.push(
          Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(""),
        );
        inputBytes += blob.size;
        batch.push({
          id,
          shelfId: "s1",
          title: "Chapter " + chapter + " image " + n,
          artist: "",
          notes: "",
          tags: [],
          sourcePage: "https://example.org/study/chapter-" + chapter,
          imageUrl: "https://example.org/" + id + ".jpg",
          host: "example.org",
          width: 768,
          height: 1024,
          mime: blob.type,
          bytes: blob.size,
          blob,
          order: n,
          savedAt: chapter * 10 + n,
        });
      }
      const tx = db.transaction(["shelves", "pieces"], "readwrite");
      if (chapter === 1)
        tx.objectStore("shelves").put({ id: "s1", name: "Batch study", createdAt: 1 });
      for (const row of batch) tx.objectStore("pieces").put(row);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
  } finally {
    db.close();
  }
  return { hashes, inputBytes };
}

async function verify(download, hashes, size, direct) {
  if (process.argv.includes("--python-reader")) {
    // Do not materialize the full ZIP in Node for the independent readback.
    const script = fileURLToPath(new URL("./check-split-pdfs.py", import.meta.url));
    const result = JSON.parse(
      execFileSync(
        process.env.PYTHON || "python3",
        [script, await download.path(), String(size), direct ? "zip64" : "classic"],
        { input: JSON.stringify(hashes), encoding: "utf8" },
      ),
    );
    assert.equal(result.files, Math.ceil(hashes.length / size));
    assert.equal(result.checked, hashes.length);
    await download.delete();
    return result;
  }
  const bytes = await readFile(await download.path());
  if (direct) assert.equal(bytes.readUInt32LE(bytes.length - 42), 0x07064b50);
  const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const files = archive.file(/\.pdf$/).sort((a, b) => a.name.localeCompare(b.name));
  assert.equal(files.length, Math.ceil(hashes.length / size));
  let checked = 0;
  for (const file of files) {
    const doc = await PDFDocument.load(await file.async("nodebuffer"));
    assert.equal(doc.getTitle(), "Batch study");
    assert.equal(doc.getPageCount(), Math.min(size, hashes.length - checked));
    for (const page of doc.getPages()) {
      const objects = page.node.Resources().lookup(PDFName.of("XObject"));
      assert.equal(objects.keys().length, 1);
      const image = objects.lookup(objects.keys()[0]);
      const digest = createHash("sha256").update(image.getContents()).digest("hex");
      assert.equal(digest, hashes[checked], "Page " + (checked + 1));
      checked++;
    }
  }
  assert.equal(checked, hashes.length);
  await download.delete();
  return { outputBytes: bytes.length, files: files.length, checked };
}

// Runs in the disposable browser context. Keep the normal path native.
async function prepareDestination({ fresh, trace, run }) {
  const dir = await navigator.storage.getDirectory();
  const name = fresh ? "part-study-" + run + ".zip" : "part-study.zip";
  const file = await dir.getFileHandle(name, { create: true });
  window.readStudy = async () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(await file.getFile());
    link.download = name;
    link.click();
    return link.href;
  };
  window.removeStudy = () => dir.removeEntry(name);
  window.showSaveFilePicker = async () => file;
  if (!trace) return;
  let bytes = 0;
  const report = (stage, details) =>
    console.info(
      "split-study " +
        JSON.stringify({
          run,
          stage,
          bytes,
          prepared: document.querySelector("[role=dialog] progress")?.value,
          ...details,
        }),
    );
  async function observe(stage, operation) {
    report(stage);
    try {
      return await operation();
    } catch (error) {
      report(stage + " failed", { error: error.name });
      throw error;
    }
  }
  const { usage, quota } = await navigator.storage.estimate();
  report("ready", { usage, quota, name });
  window.showSaveFilePicker = async () => ({
    async createWritable() {
      const sink = await observe("opening", () => file.createWritable());
      report("opened");
      let boundary = 0;
      return new WritableStream({
        async write(chunk) {
          try {
            await sink.write(chunk);
          } catch (error) {
            report("write failed", { error: error.name });
            await sink.abort(error).catch(() => {});
            throw error;
          }
          bytes += chunk.byteLength;
          if (bytes >= boundary) {
            report("writing");
            boundary = bytes + 4 * 1024 * 1024;
          }
        },
        async close() {
          await observe("closing", () => sink.close());
          report("closed");
        },
        async abort(reason) {
          report("aborting", { error: reason?.name });
          await sink.abort(reason);
        },
      });
    },
  });
}

export async function splitStudy(page, count) {
  assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 150);
  const browser = page.context().browser();
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  const { hashes, inputBytes } = await page.evaluate(seed, count);
  assert.equal(new Set(hashes).size, count * 10);
  console.log(JSON.stringify({ browser: browser.version(), count, inputBytes }));
  await page.reload();
  await page.locator(".vt-volume").first().waitFor({ timeout: 60000 });
  await click("List view");
  await click("Select all");
  const cdp = await browser.newBrowserCDPSession();
  const direct = process.argv.includes("--stream-pdfs");
  const storage = process.argv.includes("--trace-splits")
    ? await page.context().newCDPSession(page)
    : null;
  async function capacity(run, stage) {
    if (!storage) return;
    const { usage, quota, overrideActive } = await storage.send("Storage.getUsageAndQuota", {
      origin: new URL(page.url()).origin,
    });
    console.log(JSON.stringify({ run: run + 1, stage, cdpUsage: usage, cdpQuota: quota, overrideActive }));
  }
  const settle = !direct && process.argv.includes("--settle-downloads");
  const fresh = process.argv.includes("--fresh-destinations");
  const trace = process.argv.includes("--trace-splits");
  const pressure = process.argv.includes("--quota-retry");
  if (pressure) assert.ok(direct && !fresh && !trace && count >= 2 && count <= 12,
    "Use --quota-retry with --stream-pdfs, 2–12 chapters, no --trace-splits or --fresh-destinations");
  const sizes = process.argv.includes("--ten-first") ? [100, 10, 100] : [10, 100, 10];
  assert.ok(!fresh || direct, "--fresh-destinations requires --stream-pdfs");
  if (trace) {
    page.on("console", (msg) => {
      const prefix = "split-study ";
      if (msg.text().startsWith(prefix)) console.log(msg.text().slice(prefix.length));
    });
    page.on("crash", () => console.error("Split study renderer crashed"));
    page.on("pageerror", (error) => console.error("Split study page error", error.name));
  }
  if (settle) {
    await page.evaluate(() => {
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      const pending = new Set();
      const delays = [];
      const starts = new Map();
      URL.createObjectURL = (blob) => {
        const url = create(blob);
        if (blob.type === "application/zip") {
          pending.add(url);
          starts.set(url, performance.now());
        }
        return url;
      };
      URL.revokeObjectURL = (url) => {
        revoke(url);
        if (pending.delete(url)) delays.push(Math.round(performance.now() - starts.get(url)));
      };
      window.revocationStudy = { pending, delays };
    });
  }
  for (const [run, size] of sizes.entries()) {
    if (direct && (run === 0 || fresh || trace))
      await page.evaluate(prepareDestination, { fresh, trace, run: run + 1 });
    await capacity(run, "before export");
    await click("PDF (" + count + ")");
    const mode = size === 10 ? "One PDF per chapter (ZIP)" : "Split every 10 chapters (ZIP)";
    await page.getByLabel(mode, { exact: true }).check();
    if (pressure && run === 1) {
      const { checkQuotaRetry } = await import("./split-quota.mjs");
      await checkQuotaRetry(page);
    }
    const samples = [await measure(cdp)];
    const start = performance.now();
    const report = (stage) => {
      if (trace)
        console.log(
          JSON.stringify({
            run: run + 1,
            size,
            stage,
            elapsedMs: Math.round(performance.now() - start),
            ...(stage === "readback" ? {} : samples.at(-1)),
          }),
        );
    };
    report("starting");
    let running = true;
    const poll = (async () => {
      while (running) {
        await new Promise((r) => setTimeout(r, 200));
        if (running) {
          samples.push(await measure(cdp));
          if (samples.length % 5 === 0) report("sampling");
        }
      }
    })();
    let download, elapsedMs;
    try {
      if (direct) {
        await click("Stream PDF ZIP64");
        // A caught failure reopens the layout form. Do not spend four minutes
        // waiting for a successful dismissal after progress has already ended.
        await page
          .getByRole("progressbar", { name: "PDF pages prepared" })
          .waitFor({ state: "hidden", timeout: 240000 });
        if (await page.getByRole("dialog").count())
          console.log(
            "Export result",
            await page.getByRole("dialog").getByRole("alert").allTextContents(),
          );
        assert.equal(
          await page.getByRole("dialog").count(),
          0,
          "ZIP64 export returned to the layout form without saving",
        );
      } else {
        [download] = await Promise.all([
          page.waitForEvent("download", { timeout: 240000 }),
          click("Export PDF"),
        ]);
        await download.path();
      }
      elapsedMs = Math.round(performance.now() - start);
      report("saved");
    } catch (error) {
      report("failed");
      await capacity(run, "after failure");
      throw error;
    } finally {
      running = false;
      await poll;
    }
    const readings = samples.map((s) => s.processPssMiB).filter(Number.isFinite);
    if (direct) {
      // Readback happens outside the measured write interval.
      const [copy, url] = await Promise.all([
        page.waitForEvent("download", { timeout: 60000 }),
        page.evaluate(() => window.readStudy()),
      ]);
      try {
        await copy.path();
      } finally {
        await page.evaluate((url) => URL.revokeObjectURL(url), url);
      }
      report("readback");
      download = copy;
    }
    const result = await verify(download, hashes, size, direct);
    await capacity(run, "verified");
    if (fresh) await page.evaluate(() => window.removeStudy());
    await page.waitForFunction(
      (n) => JSON.parse(localStorage.getItem("vitrine-export-history-v1") ?? "[]").length === n,
      run + 1,
    );
    const latest = await page.evaluate(
      () => JSON.parse(localStorage.getItem("vitrine-export-history-v1"))[0],
    );
    assert.deepEqual(
      [latest.format, latest.outcome, latest.count],
      direct ? ["ZIP64", "written", result.files] : ["PDF ZIP", "requested", result.files],
    );
    console.log(
      JSON.stringify({
        run: run + 1,
        mode,
        direct,
        elapsedMs,
        ...result,
        before: samples[0],
        peakPssMiB: readings.length ? Math.max(...readings) : null,
        pssSamples: readings.length,
      }),
    );
  }
  if (settle) {
    await page.waitForFunction(() => window.revocationStudy.delays.length >= 3, null, {
      timeout: 90000,
    });
    const delays = await page.evaluate(() => {
      if (window.revocationStudy.pending.size) throw Error("Outstanding ZIP URL");
      return window.revocationStudy.delays;
    });
    const afterRevoke = await measure(cdp);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    console.log(
      JSON.stringify({ revokeMs: delays, afterRevoke, afterThreeSeconds: await measure(cdp) }),
    );
  }
  await storage?.detach();
  await cdp.detach();
  await page.close();
}
