import { strict as assert } from "node:assert";

// The temporary picker holds the progress dialog open, then cancels before
// any PDF is rendered. Check keyboard retry with the layout still selected.
export async function checkSplitControls(page) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  async function fits() {
    const metrics = await dialog.evaluate((el) => ({
      overflow: el.scrollWidth - el.clientWidth,
      clipped: Array.from(el.querySelectorAll("button,label"))
        .filter(
          (btn) => btn.scrollWidth > btn.clientWidth + 1 || btn.scrollHeight > btn.clientHeight + 1,
        )
        .map((btn) => btn.innerText),
    }));
    assert.deepEqual(metrics, { overflow: 0, clipped: [] });
  }
  async function focused(locator) {
    assert.ok(
      await locator.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return el === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight;
      }),
      String(locator),
    );
  }
  await page.setViewportSize({ width: 568, height: 320 });
  await button("List view").click();
  await button("Select all").click();
  const opener = page.getByRole("button", { name: /^PDF \(\d+\)$/ });
  await opener.press("Enter");
  await page.getByLabel("One combined PDF", { exact: true }).press("ArrowDown");
  const stream = button("Stream PDF ZIP64");
  await stream.waitFor();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await focused(stream);
  assert.match(
    await stream.evaluate(
      (el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent,
    ),
    /supports ZIP64/,
  );
  for (const [width, height, size] of [
    [568, 320, 100],
    [320, 480, 100],
    [320, 480, 200],
    [568, 320, 200],
    [320, 240, 200],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate((size) => (document.documentElement.style.fontSize = size + "%"), size);
    await fits();
  }
  await page.evaluate(() => {
    window.showSaveFilePicker = () =>
      new Promise((_, reject) => {
        window.rejectPicker = () => reject(new DOMException("Dismissed", "AbortError"));
      });
  });
  await page.keyboard.press("Tab");
  await focused(button("Cancel"));
  await page.keyboard.press("Tab");
  await focused(button("Export PDF"));
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await focused(stream);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !!window.rejectPicker);
  const cancel = button("Cancel PDF export");
  await cancel.waitFor();
  await fits();
  await page.keyboard.press("Tab");
  await focused(cancel);
  await page.evaluate(() => window.rejectPicker());
  await stream.waitFor();
  await focused(stream);
  const alert = dialog.getByRole("alert");
  assert.equal(await alert.count(), 0);
  await page.evaluate(() => {
    window.showSaveFilePicker = async () => ({
      async createWritable() {
        throw new DOMException("Disk full", "QuotaExceededError");
      },
    });
  });
  await page.keyboard.press("Enter");
  await alert.waitFor();
  assert.match(await alert.innerText(), /Not enough space to save ZIP64/);
  assert.ok(
    await alert.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const box = el.closest('[role="dialog"]').getBoundingClientRect();
      return el === document.activeElement && top >= box.top && top < box.bottom;
    }),
  );
  await fits();
  await page.keyboard.press("Tab");
  await focused(stream);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => /^PDF \(\d+\)$/.test(document.activeElement.innerText));
  await focused(opener);
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  assert.equal(await alert.count(), 0);
  await page.keyboard.press("Escape");
  await page.reload();
  await page.locator(".vt-volume").first().waitFor();
  console.log(
    "PASS split PDF reflow at 320px and 200% text, ZIP64 picker cancellation, keyboard retry and focused quota error.",
  );
}
