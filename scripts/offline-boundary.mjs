import assert from "node:assert/strict";

export async function checkBoundary(page, fixture, mountPreview) {
  const errors = [];
  const logs = [];
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (e) => logs.push(e.text()));
  await page.evaluate(() => {
    const read = window.fixtureBlob;
    window.calls = [];
    window.fixtureBlob = async (ordinal, signal) => {
      window.calls.push(ordinal);
      if (window.hold) {
        window.hold = false;
        window.signal = signal;
        await new Promise((resolve) => (window.release = resolve));
      }
      if (window.mappingError) throw Error("private-341/catalog.sqlite invalid mapping");
      return read(ordinal);
    };
  });
  await mountPreview(page, fixture.pages);
  const status = page.getByRole("status");
  const wait = (s) => status.filter({ hasText: s }).waitFor();
  const region = page.getByRole("region");
  const paint = () =>
    page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const hold = () =>
    page.evaluate(() => {
      window.hold = true;
      window.release = null;
    });
  const release = () => page.evaluate(() => window.release());
  await wait("Chapter 1 · Page 1");
  await region.press("ArrowLeft");
  await wait("Beginning");
  assert.deepEqual(await page.evaluate(() => window.calls), [1]);
  await hold();
  await region.press("End");
  await page.waitForFunction(() => !!window.release);
  await wait("Loading");
  await region.press("ArrowRight");
  await paint();
  // A boundary is not a new page. Keep the pending ordinal hidden until painted.
  assert.match(await status.innerText(), /Loading/);
  assert.equal(await page.getByRole("img").count(), 0);
  await release();
  await wait("Chapter 2 · Page 2");
  await region.press("ArrowRight");
  await wait("End");
  assert.equal(await page.getByRole("img").count(), 1);
  // A host mapping error must be retryable without disclosing the filename.
  await page.evaluate(() => {
    window.mappingError = true;
  });
  await region.press("ArrowLeft");
  await wait("Page unavailable");
  assert.ok(!(await page.locator("body").innerText()).includes("private-"));
  await hold();
  await page.getByRole("button", { name: "Retry page" }).click();
  await page.waitForFunction(() => !!window.release);
  await wait("Loading");
  await page.getByRole("button", { name: "Close preview" }).click();
  await page.waitForFunction(() => window.previewClosed);
  await release();
  await paint();
  assert.equal(await page.locator("canvas").count(), 0);
  assert.deepEqual(
    await page.evaluate(() => [window.previewClosed, window.signal.aborted, window.calls]),
    [true, true, [1, 4, 3, 3]],
  );
  assert.deepEqual(errors, []);
  assert.ok(!logs.join("").includes("private-"));
}
