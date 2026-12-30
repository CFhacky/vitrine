// Opt in with VITRINE_STUDIO_BENCH=96 node scripts/library-browser.mjs.
// Keep any large benchmark separate from ordinary verification.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { measure, heap } from "./publish-memory.mjs";

export async function studioZip64(page, count) {
  assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 256);
  const browser = page.context().browser();
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  const inputBytes = await page.evaluate(async (count) => {
    const source = document.createElement("canvas");
    source.width = 768;
    source.height = 1024;
    const ctx = source.getContext("2d");
    const rows = [];
    for (let index = 0; index < count; index++) {
      const gradient = ctx.createLinearGradient(0, 0, 768, 1024);
      gradient.addColorStop(0, "hsl(" + index * 13 + " 62% 32%)");
      gradient.addColorStop(1, "white");
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 768, 1024);
      ctx.font = "bold 96px serif";
      ctx.fillStyle = "black";
      ctx.fillText(String(index + 1), 76, 422);
      const blob = await new Promise((resolve) => source.toBlob(resolve));
      const id = String(index + 1);
      rows.push({
        id,
        shelfId: "s1",
        title: "Chapter 1 image " + id,
        artist: "",
        notes: "",
        tags: [],
        sourcePage: "https://example.org/book/chapter-1",
        imageUrl: "https://example.org/" + id + ".png",
        host: "example.org",
        width: 768,
        height: 1024,
        mime: blob.type,
        blob,
        bytes: blob.size,
        order: index,
        savedAt: index + 1,
      });
    }
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const transaction = db.transaction(["shelves", "pieces"], "readwrite");
      transaction.objectStore("shelves").put({ id: "s1", name: "ZIP study", createdAt: 1 });
      for (const row of rows) transaction.objectStore("pieces").put(row);
      await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
    return rows.reduce((n, row) => n + row.bytes, 0);
  }, count);
  await page.reload();
  await page.locator(".vt-volume").first().waitFor();
  await click("Studio");
  await click("Add all");
  await click("Save volume");
  await page.evaluate((count) => {
    const key = "vitrine-studio-v1";
    const [project] = JSON.parse(localStorage.getItem(key));
    const item = project.items[0];
    item.pageOrder = Array.from({ length: count }, (_, i) => String(i + 1));
    item.rotations = item.pageOrder.map((id) => [id, 90]);
    localStorage.setItem(key, JSON.stringify([project]));
  }, count);
  await page.reload();
  await page.locator(".vt-volume").first().waitFor();
  await click("Studio");
  await page.evaluate(async () => {
    const directory = await navigator.storage.getDirectory();
    const destination = await directory.getFileHandle("study.zip", { create: true });
    window.showSaveFilePicker = async () => destination;
    const original = HTMLCanvasElement.prototype.toBlob;
    window.encodedPages = 0;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      if (this.width === 1024 && this.height === 768) window.encodedPages++;
      return original.apply(this, args);
    };
  });
  const browserCdp = await browser.newBrowserCDPSession();
  const renderer = await page.context().newCDPSession(page);
  const samples = [await measure(browserCdp)];
  const heaps = [await heap(renderer)];
  let running = true;
  async function poll(read, out) {
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (running) out.push(await read());
    }
  }
  const sampling = Promise.all([
    poll(() => measure(browserCdp), samples),
    poll(() => heap(renderer), heaps),
  ]);
  const start = performance.now();
  let beforePicker;
  let pickerMs;
  let totalMs;
  try {
    await click("Save files");
    await page.getByRole("button", { name: "Stream ZIP64" }).waitFor({ timeout: 120000 });
    beforePicker = await page.evaluate(() => window.encodedPages);
    pickerMs = Math.round(performance.now() - start);
    await click("Stream ZIP64");
    await page.getByText(/Wrote ZIP64/).waitFor({ timeout: 120000 });
    totalMs = Math.round(performance.now() - start);
  } finally {
    running = false;
    await sampling;
  }
  assert.equal(await page.evaluate(() => window.encodedPages), count);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 60000 }),
    page.evaluate(async () => {
      const directory = await navigator.storage.getDirectory();
      const handle = await directory.getFileHandle("study.zip");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await handle.getFile());
      link.download = "study.zip";
      link.click();
    }),
  ]);
  const bytes = await readFile(await download.path());
  assert.equal(bytes.readUInt32LE(bytes.length - 42), 0x07064b50);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const manifest = JSON.parse(await zip.file(/manifest\.json$/)[0].async("string"));
  const rows = manifest.chapters.flatMap((ch) => ch.pages);
  assert.equal(rows.length, count);
  for (const row of rows) {
    assert.equal(row.derivative.clockwiseDegrees, 90);
    const png = await zip.file(row.file).async("nodebuffer");
    assert.equal(png.readUInt32BE(16), 1024);
    assert.equal(png.readUInt32BE(20), 768);
    assert.equal(createHash("sha256").update(png).digest("hex"), row.sha256);
  }
  const peak = {};
  for (const sample of [...samples, ...heaps])
    for (const [key, n] of Object.entries(sample)) peak[key] = Math.max(peak[key] ?? 0, n);
  console.log(
    JSON.stringify({
      browser: browser.version(),
      count,
      inputBytes,
      outputBytes: bytes.length,
      beforePicker,
      pickerMs,
      totalMs,
      before: { ...samples[0], ...heaps[0] },
      sampledPeaks: peak,
      samples: samples.length,
      completePssSamples: samples.filter((s) => "processPssMiB" in s).length,
    }),
  );
  await browserCdp.detach();
  await page.close();
}
