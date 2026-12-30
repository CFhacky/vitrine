// VITRINE_BROWSER=firefox node scripts/accessibility-browser.mjs --pdf-retries
// Use the browser's real classic download. The ZIP64 picker and file are
// simulated so this also covers engines without a native save picker.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";

export async function checkPdfRetries(page) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const opener = button("PDF (2)");
  const dialog = page.getByRole("dialog");
  const alert = dialog.getByRole("alert");
  const history = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("vitrine-export-history-v1") ?? "[]"));
  const downloads = [];
  page.on("download", (file) => downloads.push(file));
  async function focused(control) {
    assert.ok(
      await control.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return el === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight;
      }),
      String(control),
    );
  }

  for (const stream of [false, true]) {
    await page.setViewportSize({ width: 320, height: 480 });
    await page.reload();
    await page.locator(".vt-volume").first().waitFor();
    const prior = await history();
    const before = downloads.length;
    await page.evaluate((stream) => {
      let attempts = 0;
      if (!stream) {
        delete window.showSaveFilePicker;
        const read = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = async function () {
          if (this.type === "application/pdf" && ++attempts <= 2)
            throw new Error("private-fixture/cabinet.pdf");
          return read.call(this);
        };
        return;
      }
      window.showSaveFilePicker = async () => {
        if (++attempts === 1) throw new Error("private-fixture/picker.zip");
        return {
          async createWritable() {
            if (attempts === 2) throw new DOMException("private-fixture/full.zip", "QuotaExceededError");
            const chunks = [];
            return new WritableStream({
              write(chunk) {
                chunks.push(chunk);
              },
              async close() {
                window.zipBytes = Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
              },
            });
          },
        };
      };
    }, stream);

    await button("List view").press("Enter");
    await button("Select all").press("Enter");
    await opener.press("Enter");
    await page.getByLabel("One combined PDF", { exact: true }).press("ArrowDown");
    await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    await page.setViewportSize({ width: 320, height: 240 });
    const action = button(stream ? "Stream PDF ZIP64" : "Export PDF");
    await action.focus();
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "alert");
      assert.match(
        await alert.innerText(),
        !stream ? /Could not prepare the PDF ZIP/ :
          attempt === 0 ? /Could not write ZIP64/ : /Not enough space to save ZIP64/,
      );
      assert.doesNotMatch(await dialog.innerText(), /private-fixture/);
      assert.equal(downloads.length, before);
      assert.deepEqual(await history(), prior);
      await page.keyboard.press("Tab");
      if (!stream) {
        await focused(button("Cancel"));
        await page.keyboard.press("Tab");
      }
      await focused(action);
    }

    const download = stream ? null : page.waitForEvent("download");
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.innerText === "PDF (2)");
    await focused(opener);
    const bytes = stream
      ? Buffer.from(await page.evaluate(() => window.zipBytes))
      : await readFile(await (await download).path());
    const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
    assert.equal(archive.file(/\.pdf$/).length, 2);
    assert.equal(downloads.length, before + Number(!stream));
    const [saved, ...previous] = await history();
    assert.deepEqual(previous, prior);
    assert.deepEqual(
      [saved.format, saved.outcome, saved.count],
      stream ? ["ZIP64", "written", 2] : ["PDF ZIP", "requested", 2],
    );
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    assert.equal(await alert.count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    console.log(
      "PASS",
      saved.format,
      "repeated failure, keyboard retry, 2 PDF entries, one history record and visible opener.",
    );
  }
}
