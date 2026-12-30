import { strict as assert } from "node:assert";
import { PDFDocument } from "pdf-lib";

// The picker is emulated. Only the final retry writes to a real file inside
// the disposable Chromium context. Never fall back to another destination
// after a chosen file becomes unavailable.
export async function checkPdfDestination(page, snapshot) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const baseline = await snapshot(page);
  const downloads = [];
  const received = (download) => downloads.push(download.suggestedFilename());
  page.on("download", received);
  await page.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle("picked.pdf", { create: true });
    window.pdfPicks = 0;
    window.showSaveFilePicker = async () => {
      switch (++window.pdfPicks) {
        case 1:
          throw new DOMException("Cancelled", "AbortError");
        case 2:
          return {
            async createWritable() {
              throw new DOMException("Permission revoked", "NotAllowedError");
            },
          };
        case 3:
          return {
            async createWritable() {
              return new WritableStream({
                write() {
                  throw new DOMException("Disk full", "QuotaExceededError");
                },
              });
            },
          };
        case 4:
          throw new DOMException("Picker denied", "NotAllowedError");
        case 5:
          throw new DOMException("Picker blocked", "SecurityError");
        case 6:
          throw new Error("Picker unavailable");
        default:
          return handle;
      }
    };
  });
  for (let pick = 1; pick <= 7; pick++) {
    await button("Studio").click();
    await button("Export PDF").click();
    await page.waitForFunction(
      (n) => window.pdfPicks === n ||
        document.querySelector('[role="dialog"]')?.textContent.includes("PDF ready"),
      pick,
    );
    if ((await page.evaluate(() => window.pdfPicks)) < pick)
      await button("Choose where to save").click();
    await page.waitForFunction((n) => window.pdfPicks === n, pick);
    await button("Cancel PDF export").waitFor({ state: "hidden" });
    if (pick < 7) {
      assert.deepEqual(downloads, [], "Unexpected fallback on attempt " + pick);
      assert.deepEqual(await snapshot(page), baseline);
    }
  }
  await page.waitForFunction(
    () => JSON.parse(localStorage.getItem("vitrine-export-history-v1"))[0]?.format === "PDF",
  );
  const result = await snapshot(page);
  assert.equal(result.exports[0].outcome, "written");
  assert.deepEqual(result.exports.slice(1), baseline.exports);
  assert.deepEqual(result.pages, baseline.pages);
  const bytes = await page.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle("picked.pdf")).getFile();
    return Array.from(new Uint8Array(await file.arrayBuffer()));
  });
  assert.equal((await PDFDocument.load(Uint8Array.from(bytes))).getPageCount(), 14);
  assert.deepEqual(downloads, []);
  page.off("download", received);
  console.log(
    "PASS PDF picker cancellation, denial, security and unexpected errors, denied write, disk-full stream, no alternate download and direct 14-sheet retry.",
  );
}
