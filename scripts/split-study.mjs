// VITRINE_SPLIT_BENCH=100 node scripts/library-browser.mjs
// Add --settle-downloads to observe URL revocation without forcing garbage collection.
// Each chapter has ten generated JPEGs. Three consecutive exports use one
// disposable cabinet and the real download flow. No live collection is used.
import assert from "node:assert/strict";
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

async function verify(download, hashes, size) {
  const bytes = await readFile(await download.path());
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
  const settle = process.argv.includes("--settle-downloads");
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
  for (const [run, size] of [10, 100, 10].entries()) {
    await click("PDF (" + count + ")");
    const mode = size === 10 ? "One PDF per chapter (ZIP)" : "Split every 10 chapters (ZIP)";
    await page.getByLabel(mode, { exact: true }).check();
    const samples = [await measure(cdp)];
    let running = true;
    const poll = (async () => {
      while (running) {
        await new Promise((r) => setTimeout(r, 200));
        if (running) samples.push(await measure(cdp));
      }
    })();
    const start = performance.now();
    let download, elapsedMs;
    try {
      [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 240000 }),
        click("Export PDF"),
      ]);
      await download.path();
      elapsedMs = Math.round(performance.now() - start);
    } finally {
      running = false;
      await poll;
    }
    const readings = samples.map((s) => s.processPssMiB).filter(Number.isFinite);
    const result = await verify(download, hashes, size);
    await page.waitForFunction(
      (n) => JSON.parse(localStorage.getItem("vitrine-export-history-v1") ?? "[]").length === n,
      run + 1,
    );
    const latest = await page.evaluate(
      () => JSON.parse(localStorage.getItem("vitrine-export-history-v1"))[0],
    );
    assert.deepEqual(
      [latest.format, latest.outcome, latest.count],
      ["PDF ZIP", "requested", result.files],
    );
    console.log(
      JSON.stringify({
        run: run + 1,
        mode,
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
  await cdp.detach();
  await page.close();
}
