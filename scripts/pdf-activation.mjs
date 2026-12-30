import { strict as assert } from "node:assert";
import { PDFDocument } from "pdf-lib";
import { checkSplitControls } from "./pdf-controls.mjs";

// Hold a generated cover until Chromium's actual transient activation expires.
// Do not mock userActivation. The test picker writes only to a temporary origin.
export async function checkPdfActivation(page, snapshot) {
  await checkSplitControls(page);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const baseline = await snapshot(page);
  const downloads = [];
  const received = (download) => downloads.push(download.suggestedFilename());
  page.on("download", received);
  await page.evaluate(async () => {
    const folder = await navigator.storage.getDirectory();
    const handle = await folder.getFileHandle("after-render.pdf", { create: true });
    window.activationChecks = [];
    window.showSaveFilePicker = async () => {
      window.activationChecks.push(navigator.userActivation.isActive);
      if (!navigator.userActivation.isActive)
        throw new DOMException("Gesture expired", "SecurityError");
      return handle;
    };
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      if (!window.delayNextPdf || this.width !== 1600) return encode.call(this, callback, ...args);
      window.delayNextPdf = false;
      return encode.call(
        this,
        (blob) => {
          const finish = () => {
            if (navigator.userActivation.isActive) window.setTimeout(finish, 100);
            else callback(blob);
          };
          finish();
        },
        ...args,
      );
    };
    window.restoreEncoding = () => {
      HTMLCanvasElement.prototype.toBlob = encode;
    };
  });
  const save = button("Choose where to save");
  await page.setViewportSize({ width: 320, height: 620 });
  for (const key of ["Escape", "Enter"]) {
    await button("Studio").click();
    await page.evaluate(() => {
      window.delayNextPdf = true;
    });
    await button("Export PDF").click();
    // Poll inside the page. Repeated Playwright locator calls can refresh
    // transient activation while the browser encodes the cover.
    await page.waitForFunction(
      () =>
        document.querySelector('[role="dialog"]')?.textContent.includes("PDF ready") ||
        window.activationChecks.length,
      undefined,
      { timeout: 20000 },
    );
    assert.deepEqual(await page.evaluate(() => window.activationChecks), []);
    assert.ok(await save.evaluate((el) => document.activeElement === el));
    assert.ok(
      await page
        .getByRole("dialog", { name: "PDF ready" })
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
    await page.setViewportSize({ width: 568, height: 240 });
    assert(await page.getByRole("dialog", { name: "PDF ready" }).evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    }));
    await page.setViewportSize({ width: 320, height: 620 });
    await page.keyboard.press(key);
    await button("Cancel PDF export").waitFor({ state: "hidden" });
    if (key === "Escape") assert.deepEqual(await snapshot(page), baseline);
  }
  assert.deepEqual(await page.evaluate(() => window.activationChecks), [true]);
  const result = await snapshot(page);
  assert.equal(result.exports[0].outcome, "written");
  assert.deepEqual(result.exports.slice(1), baseline.exports);
  assert.deepEqual(result.pages, baseline.pages);
  const bytes = await page.evaluate(async () => {
    window.restoreEncoding();
    const folder = await navigator.storage.getDirectory();
    const file = await (await folder.getFileHandle("after-render.pdf")).getFile();
    return Array.from(new Uint8Array(await file.arrayBuffer()));
  });
  assert.equal((await PDFDocument.load(Uint8Array.from(bytes))).getPageCount(), 14);
  assert.deepEqual(downloads, []);
  page.off("download", received);
  console.log(
    "PASS expired PDF activation, keyboard cancellation and explicit 14-page save at 320 px.",
  );
}
