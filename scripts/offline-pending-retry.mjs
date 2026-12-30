import assert from "node:assert/strict";

// Repeated keyboard activation must not abort a pending retry and queue
// another read behind it. Release the real page before counting requests.
export async function checkPendingRetry(page, fixture, mountPreview) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 320, height: 240 });
  await page.evaluate(() => {
    const read = window.fixtureBlob;
    window.calls = [];
    window.fixtureBlob = async (ordinal, signal) => {
      window.calls.push(ordinal);
      if (window.calls.length === 1) throw Error("Unavailable");
      if (window.calls.length === 2) {
        window.retrySignal = signal;
        await new Promise((resolve) => (window.release = resolve));
      }
      return read(ordinal, signal);
    };
  });
  await mountPreview(page, fixture.pages);
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  const retry = page.getByRole("button", { name: "Retry page" });
  await retry.press("Enter");
  await page.waitForFunction(() => !!window.release);
  await page.getByRole("status").filter({ hasText: "Loading" }).waitFor();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  const disabled = await retry.isDisabled();
  assert.ok(await retry.evaluate((button) => document.activeElement === button));
  await page.evaluate(() => window.release());
  await page.getByRole("img", { name: "Chapter 1 · Page 1" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [1, 1]);
  assert.equal(await page.evaluate(() => window.retrySignal.aborted), false);
  assert.ok(disabled, "The pending Retry control should announce its disabled state");
  assert.equal(await retry.count(), 0);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.previewClosed);
  assert.deepEqual(errors, []);
  console.log("PASS repeated Enter and Space during a slow retry caused only one retry read.");
}
