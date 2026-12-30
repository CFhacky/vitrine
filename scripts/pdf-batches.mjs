import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName } from "pdf-lib";

// Three series have the same printed chapter numbers. Check every file,
// its title and the destination of every outline after crossing series.
export async function checkPdfBatches(page) {
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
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
  // Stop while the first PDF is being read for ZIP checksumming. Later
  // parts must remain unread, even when they have finished encoding.
  const history = await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    window.checkedPDFs = 0;
    Blob.prototype.arrayBuffer = async function () {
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
  await click("Export PDF");
  await page.waitForFunction(() => !!window.releasePdfRead, null, { timeout: 60000 });
  await click("Cancel PDF export");
  await page.evaluate(() => window.releasePdfRead());
  await page.getByRole("button", { name: "Export PDF", exact: true }).waitFor();
  const result = await page.evaluate(() => {
    window.restorePdfRead();
    return [window.checkedPDFs, localStorage.getItem("vitrine-export-history-v1")];
  });
  assert.deepEqual(result, [1, history]);
  assert.deepEqual(downloads, []);
  page.off("download", received);
  await click("Cancel");
  console.log("PASS cancelled PDF ZIP after one checksum read without download or history entry.");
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
}
