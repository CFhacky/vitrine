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
        const box = el.closest('[role="dialog"]')?.getBoundingClientRect();
        return (
          el === document.activeElement &&
          rect.top >= (box?.top ?? 0) - 1 &&
          rect.bottom <= (box?.bottom ?? innerHeight) + 1
        );
      }),
      String(control),
    );
  }

  async function resize(width) {
    await page.setViewportSize({ width, height: 240 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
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
      for (const width of [320, 568, 320]) {
        await resize(width);
        assert.ok(
          await alert.evaluate((el) => {
            const top = el.getBoundingClientRect().top;
            const box = el.closest('[role="dialog"]').getBoundingClientRect();
            return el === document.activeElement && top >= box.top && top < box.bottom;
          }),
          "The beginning of the error should stay visible at " + width,
        );
      }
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

  // The picker API is simulated. Let actual activation expire before the
  // browser finishes the first image read so the long filename is shown.
  const prior = await history();
  const before = downloads.length;
  await page.addInitScript(() => {
    window.showOpenFilePicker ??= async () => [];
    window.picks = 0;
    window.showSaveFilePicker = async () => {
      window.picks++;
      throw new DOMException("Cancelled", "AbortError");
    };
  });
  await page.setViewportSize({ width: 320, height: 480 });
  await page.reload();
  await page.locator(".vt-volume").first().waitFor();
  await button("Studio").press("Enter");
  const title = "W".repeat(64);
  await page.getByLabel("Volume title").fill(title);
  await button("Add all").press("Enter");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (this.type === "image/png") {
        Blob.prototype.arrayBuffer = read;
        while (navigator.userActivation.isActive)
          await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return read.call(this);
    };
  });
  await page.setViewportSize({ width: 320, height: 240 });
  await button("Export PDF").press("Enter");
  await page.waitForFunction(
    () =>
      document.querySelector('[role="dialog"]')?.textContent.includes("PDF ready") || window.picks,
  );
  assert.equal(await page.evaluate(() => window.picks), 0);
  assert.ok((await dialog.getByRole("status").innerText()).includes(title + ".pdf"));
  const save = button("Choose where to save");
  await focused(save);
  await page.keyboard.press("Tab");
  await focused(button("Cancel PDF export"));
  await page.keyboard.press("Shift+Tab");
  await focused(save);
  for (const width of [568, 320]) {
    await resize(width);
    await focused(save);
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.picks), 0);
  assert.equal(downloads.length, before);
  assert.deepEqual(await history(), prior);
  console.log(
    "PASS long filename and error reflow, keyboard cancellation and unchanged history at 200% text.",
  );
}
