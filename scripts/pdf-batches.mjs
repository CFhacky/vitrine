import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName } from "pdf-lib";

// Three series have the same printed chapter numbers. Check every file,
// its title and the destination of every outline after crossing series.
export async function checkPdfBatches(page) {
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await exerciseStreaming(page, click);
  const noFilePicker = await page.addInitScript(() => {
    delete window.showOpenFilePicker;
    delete window.showSaveFilePicker;
  });
  await page.reload();
  await noFilePicker.dispose();
  await click("List view");
  await click("Select all");
  const chapters = ["Ash & Iron", "The Blue Orchard", "The Long Crossing"].flatMap((series) =>
    Array.from({ length: 8 }, (_, i) => ({ series, chapter: i + 1 })),
  );
  async function checkPdf(bytes, expected) {
    const doc = await PDFDocument.load(bytes);
    const mixed = new Set(expected.map((c) => c.series)).size > 1;
    assert.equal(doc.getTitle(), mixed ? "Vitrine collection" : expected[0].series);
    assert.equal(doc.getPageCount(), expected.length * 6);
    const root = doc.catalog.lookup(PDFName.of("Outlines"), PDFDict);
    let entry = root.lookup(PDFName.of("First"), PDFDict);
    for (const [i, { series, chapter }] of expected.entries()) {
      const title = entry.lookup(PDFName.of("Title"), PDFHexString).decodeText();
      assert.equal(title, series + " — Chapter " + chapter);
      const dest = entry.lookup(PDFName.of("Dest"), PDFArray);
      assert.equal(dest.get(0), doc.getPage(i * 6).ref);
      entry = entry.lookupMaybe(PDFName.of("Next"), PDFDict);
    }
    assert.equal(entry, undefined);
  }
  // Stop while the first PDF is being read for ZIP checksumming. No later
  // chapter should have been prepared or read.
  const history = await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    window.checkedPDFs = 0;
    window.checkedImages = 0;
    Blob.prototype.arrayBuffer = async function () {
      if (this.type === "image/png") window.checkedImages++;
      if (this.type === "application/pdf" && ++window.checkedPDFs === 1) {
        await new Promise((resolve) => {
          window.releasePdfRead = resolve;
        });
      }
      return read.call(this);
    };
    window.restorePdfRead = () => {
      Blob.prototype.arrayBuffer = read;
    };
    return localStorage.getItem("vitrine-export-history-v1");
  });
  const downloads = [];
  const received = (file) => downloads.push(file.suggestedFilename());
  page.on("download", received);
  await click("PDF (24)");
  await page.getByLabel("One PDF per chapter (ZIP)", { exact: true }).check();
  assert.equal(await page.getByRole("button", { name: "Stream PDF ZIP64" }).count(), 0);
  await click("Export PDF");
  await page.waitForFunction(() => !!window.releasePdfRead, null, { timeout: 60000 });
  await click("Cancel PDF export");
  await page.evaluate(() => window.releasePdfRead());
  await page.getByRole("button", { name: "Export PDF", exact: true }).waitFor();
  const result = await page.evaluate(() => {
    window.restorePdfRead();
    return [
      window.checkedPDFs,
      window.checkedImages,
      localStorage.getItem("vitrine-export-history-v1"),
    ];
  });
  assert.deepEqual(result, [1, 6, history]);
  assert.deepEqual(downloads, []);
  page.off("download", received);
  await click("Cancel");
  console.log(
    "PASS cancelled PDF ZIP after six pages and one checksum read without download or history entry.",
  );
  for (const [label, size] of [
    ["One PDF per chapter (ZIP)", 1],
    ["Split every 10 chapters (ZIP)", 10],
    ["One combined PDF", 24],
  ]) {
    await click("PDF (24)");
    await page.getByLabel(label, { exact: true }).check();
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 60000 }),
      click("Export PDF"),
    ]);
    const bytes = await readFile(await download.path());
    if (size === 24) {
      assert.equal(download.suggestedFilename(), "vitrine-collection.pdf");
      await checkPdf(bytes, chapters);
    } else {
      assert.equal(download.suggestedFilename(), "vitrine-collection-pdfs.zip");
      const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
      const files = archive.file(/\.pdf$/).sort((a, b) => a.name.localeCompare(b.name));
      assert.equal(files.length, Math.ceil(chapters.length / size));
      for (const [index, file] of files.entries()) {
        const first = index * size;
        const expected = chapters.slice(first, first + size);
        const title =
          expected.at(-1).series === expected[0].series
            ? expected[0].series.replace(/[^a-z]+/gi, "-")
            : "Vitrine-collection";
        assert.ok(
          file.name.startsWith(String(first + 1).padStart(4, "0") + "-" + title + "-"),
          file.name,
        );
        await checkPdf(await file.async("nodebuffer"), expected);
      }
    }
  }
  console.log(
    "PASS 3 series, 24 chapters, 144 pages in combined, per-chapter and ten-chapter PDF exports with verified labels and destinations.",
  );
  await checkSlowConfirmation(page, click);
}

async function exerciseStreaming(page, click) {
  await page.reload();
  await click("List view");
  await click("Select all");
  await click("PDF (24)");
  assert.equal(await page.getByRole("button", { name: "Stream PDF ZIP64" }).count(), 0);
  await page.getByLabel("One PDF per chapter (ZIP)", { exact: true }).check();
  const baseline = await page.evaluate(async () => {
    const directory = await navigator.storage.getDirectory();
    const dest = await directory.getFileHandle("test.zip", { create: true });
    const initial = await dest.createWritable();
    await initial.write("prior archive");
    await initial.close();
    const state = (window.streamCheck = {
      picks: 0,
      reads: 0,
      atPicker: [],
      staged: 0,
      aborted: [],
    });
    window.readPrior = async () => (await dest.getFile()).text();
    window.readMagic = async () => (await dest.getFile()).slice(0, 4).text();
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (this.type === "image/png") {
        state.reads++;
        // Stall the second PDF of the successful retry until transient
        // activation expires naturally. The picker must not reopen.
        if (state.scenario === "retry" && state.reads === 7) {
          while (navigator.userActivation.isActive) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          state.expired = true;
        }
        if (state.scenario === "stop" && state.reads === 1)
          await new Promise((r) => {
            window.unblockPart = r;
          });
      }
      return read.call(this);
    };
    window.showSaveFilePicker = async ({ suggestedName }) => {
      state.reads = 0;
      state.atPicker.push([suggestedName, navigator.userActivation.isActive]);
      state.picks++;
      const { scenario } = state;
      if (scenario === "cancel") throw new DOMException("Cancelled", "AbortError");
      if (scenario === "stop" || scenario === "retry") return dest;
      const full = () => {
        throw new DOMException("Disk full", "QuotaExceededError");
      };
      return {
        async createWritable() {
          if (scenario === "lost") throw new DOMException("Destination lost", "AbortError");
          if (scenario === "open") full();
          // Use the real staged OPFS file. Throw before commit, leaving
          // disposal to the production abort path, not the fixture.
          const sink = await dest.createWritable();
          const abort = sink.abort.bind(sink);
          sink.abort = async (reason) => {
            await abort(reason);
            state.aborted.push(scenario);
          };
          if (scenario === "close") sink.close = async () => full();
          if (scenario === "write") {
            const get = sink.getWriter.bind(sink);
            sink.getWriter = () => {
              const writer = get();
              const write = writer.write.bind(writer);
              writer.write = async (chunk) => {
                await write(chunk);
                state.staged += chunk.byteLength;
                full();
              };
              return writer;
            };
          }
          return sink;
        },
      };
    };
    return localStorage.getItem("vitrine-export-history-v1");
  });
  const downloads = [];
  const record = (item) => downloads.push(item.suggestedFilename());
  page.on("download", record);
  const cases = [
    ["cancel", 0],
    ["open", 0],
    ["write", 6],
    ["close", 144],
    ["stop", 1],
    ["lost", 0],
    ["retry", 144],
  ];
  for (const [index, [scenario, reads]] of cases.entries()) {
    const before = await page.evaluate((scenario) => {
      window.streamCheck.scenario = scenario;
      return window.exportMessages().length;
    }, scenario);
    const viewport = page.viewportSize();
    if (scenario === "stop") {
      await page.setViewportSize({ width: 320, height: 480 });
      await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
      const sheet = page.getByRole("dialog", { name: "Export PDF" });
      assert(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await page.getByRole("button", { name: "Stream PDF ZIP64" }).press("Enter");
    } else await click("Stream PDF ZIP64");
    await page.waitForFunction((expected) => window.streamCheck.picks === expected, index + 1);
    if (scenario === "retry") break;
    if (scenario === "stop") {
      await page.waitForFunction(() => !!window.unblockPart);
      await page.getByRole("button", { name: "Cancel PDF export" }).waitFor();
      await page.keyboard.press("Escape");
      await page.evaluate(() => window.unblockPart());
      await page.waitForFunction(() => document.activeElement?.hasAttribute("data-pdf-stream"));
      await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
      await page.setViewportSize(viewport);
    }
    await page.getByRole("button", { name: "Stream PDF ZIP64" }).waitFor();
    assert.deepEqual(
      await page.evaluate((start) => window.exportMessages().slice(start), before),
      [],
      scenario,
    );
    const messages = await page.getByRole("dialog").getByRole("alert").allTextContents();
    if (["open", "write", "close"].includes(scenario)) {
      assert.equal(messages.length, 1, scenario);
      assert.match(messages[0], /Not enough space to save ZIP64/);
    } else if (scenario === "lost") {
      assert.match(messages[0], /ZIP64 write interrupted/);
    } else assert.deepEqual(messages, [], scenario);
    assert.equal(await page.evaluate(() => window.readPrior()), "prior archive", scenario);
    assert.equal(
      await page.evaluate(() => localStorage.getItem("vitrine-export-history-v1")),
      baseline,
      scenario,
    );
    assert.equal(await page.evaluate(() => window.streamCheck.reads), reads, scenario);
    assert.deepEqual(downloads, [], scenario);
  }
  await page.waitForFunction(() => window.streamCheck.expired, undefined, { timeout: 20000 });
  await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 60000 });
  await page.waitForFunction(
    (before) => localStorage.getItem("vitrine-export-history-v1") !== before,
    baseline,
  );
  const [latest, ...previous] = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("vitrine-export-history-v1")),
  );
  assert.deepEqual(previous, JSON.parse(baseline ?? "[]"));
  assert.equal(await page.evaluate(() => window.readMagic()), "PK\x03\x04");
  assert.deepEqual([latest.format, latest.outcome, latest.count], ["ZIP64", "written", 24]);
  const result = await page.evaluate(() => window.streamCheck);
  assert.deepEqual(
    result.atPicker,
    Array(cases.length).fill(["vitrine-collection-pdfs.zip", true]),
  );
  assert.ok(result.staged > 0);
  assert.deepEqual(result.aborted, ["write", "close"]);
  assert.equal(result.reads, 144);
  assert.deepEqual(downloads, []);
  page.off("download", record);
  console.log(
    "PASS PDF ZIP64 picker cancellation, quota at open, staged write and close, mid-render stop, prior file and history preservation, retry beyond gesture expiry.",
  );
}

// Confirming an incomplete chapter can take longer than Chromium's initial
// gesture. Exercise the real confirmation and keyboard handoff in this
// disposable cabinet, after all other tests on this page have finished.
async function checkSlowConfirmation(page, click) {
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("vitrine-imports", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction("jobs", "readwrite");
      const missing = ["https://example.org/missing.jpg"];
      tx.objectStore("jobs").put({
        url: "https://example.org/comic/book1-chapter-1/?fixture-ticket=book-private",
        shelfId: "s1",
        label: "Chapter 1",
        expected: missing,
        missing,
        state: "incomplete",
        reason: "missing",
      });
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  });
  await page.reload();
  await page.getByText("Incomplete imports (1)").waitFor();
  await click("List view");
  await click("Select all");
  await click("PDF (24)");
  await page.getByLabel("One PDF per chapter (ZIP)", { exact: true }).check();
  await page.evaluate(() => {
    window.activations = [];
    window.showSaveFilePicker = async () => {
      window.activations.push(navigator.userActivation.isActive);
      throw new DOMException("Cancelled", "AbortError");
    };
  });
  const dialogPromise = page.waitForEvent("dialog");
  const action = page.getByRole("button", { name: "Stream PDF ZIP64" }).click({ timeout: 20000 });
  const confirm = await dialogPromise;
  await new Promise((resolve) => setTimeout(resolve, 6200));
  await confirm.accept();
  await action;
  assert.match(confirm.message(), /unresolved imports/);
  await page.getByRole("dialog", { name: "Choose ZIP64 destination" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.activations), []);
  await page.getByRole("button", { name: "Choose where to save" }).press("Enter");
  await page.getByRole("button", { name: "Stream PDF ZIP64" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.activations), [true]);
  console.log("PASS fresh ZIP64 picker gesture after a slow incomplete chapter confirmation.");
}
