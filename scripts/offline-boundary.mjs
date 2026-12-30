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
  // Make the sole linked page a chapter of its own without changing host ordinals.
  const pages = fixture.pages.map((entry, i) => ({
    ...entry,
    chapter: i < 2 ? i + 1 : 3,
    page: i < 2 ? 1 : entry.page,
  }));
  await mountPreview(page, pages);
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
  assert.equal(await status.getAttribute("aria-atomic"), "true");
  // Explicit chapter selection should announce a missing chapter. Interrupt
  // a jump to its neighbour and ensure the old paint cannot replace it.
  const offline = "Chapter 2 · Page 1 Source required";
  await page.keyboard.press("]");
  await wait(offline);
  await hold();
  await page.keyboard.press("]");
  await page.waitForFunction(() => !!window.release);
  await wait("Loading");
  await page.keyboard.press("[");
  await wait(offline);
  assert.equal(await page.evaluate(() => window.signal.aborted), true);
  await release();
  await paint();
  assert.ok(await region.evaluate((el) => el === document.activeElement));
  assert.equal(await page.getByRole("img").count(), 0);
  assert.equal(await page.getByLabel("Page number").inputValue(), "2");
  await wait(offline);
  await page.keyboard.press("PageUp");
  await wait("Chapter 1 · Page 1");
  await page.keyboard.press("PageDown");
  await wait("Chapter 3 · Page 1 Skipped 1");
  await page.getByRole("img", { name: "Chapter 3 · Page 1" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [1, 3, 1, 3]);
  console.log(
    "PASS offline chapter, interrupted chapter jump, focus and accessible page position.",
  );

  await hold();
  await region.press("End");
  await page.waitForFunction(() => !!window.release);
  await wait("Loading");
  await region.press("ArrowRight");
  await paint();
  // A boundary is not a new page. Keep the pending ordinal hidden until painted.
  assert.match(await status.innerText(), /Loading/);
  assert.equal(await page.getByRole("img").count(), 0);
  const field = page.getByLabel("Page number", { exact: true });
  await field.fill("1");
  await release();
  await wait("Chapter 3 · Page 2");
  assert.equal(await field.inputValue(), "1", "Late paint discarded a new page number");
  assert.ok(await field.evaluate((el) => document.activeElement === el));
  await field.press("Enter");
  await wait("Chapter 1 · Page 1");
  await region.press("End");
  await wait("Chapter 3 · Page 2");
  assert.equal(await field.inputValue(), "4");
  console.log(
    "PASS late paint retained a typed destination. Enter and End then reached the requested pages.",
  );
  await region.press("ArrowRight");
  await wait("End");
  assert.equal(await page.getByRole("img").count(), 1);
  // A host mapping error must be retryable without disclosing the filename.
  await page.evaluate(() => {
    window.mappingError = true;
  });
  // Help can outlive its opener. Resolve both a failed turn and a
  // successful retry while the native modal owns keyboard focus.
  await page.setViewportSize({ width: 320, height: 240 });
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  const dialog = page.getByRole("dialog", { name: "Keyboard help" });
  const readBehindHelp = async (key, result) => {
    await hold();
    await page.keyboard.press(key);
    await page.waitForFunction(() => !!window.release);
    await wait("Loading");
    await page.keyboard.press("?");
    await dialog.waitFor();
    await release();
    // The preview is inert until the dialog closes.
    await page.waitForFunction(
      (text) => document.querySelector('[role="status"]').innerText.includes(text),
      result,
    );
    assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)));
  };
  const checkReturn = async (target) => {
    await dialog.waitFor({ state: "hidden" });
    await paint();
    assert.ok(
      await target.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return (
          el === document.activeElement &&
          box.top >= 0 &&
          box.bottom <= innerHeight &&
          el.getAttribute("aria-describedby") === document.querySelector('[role="status"]').id
        );
      }),
      "Help must return to a visible control with the latest page status.",
    );
  };
  const retry = page.getByRole("button", { name: "Retry page" });
  await page.getByRole("button", { name: "Fit width" }).focus();
  await readBehindHelp("ArrowLeft", "Page unavailable");
  await page.keyboard.press("Escape");
  await checkReturn(retry);
  await wait("Page unavailable");
  await hold();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !!window.release);
  await wait("Loading");
  await release();
  await wait("Page unavailable");
  await checkReturn(retry);
  await page.evaluate(() => (window.mappingError = false));
  await readBehindHelp("Enter", "Chapter 3 · Page 1");
  await dialog.getByRole("button", { name: "Close help" }).press("Enter");
  await checkReturn(page.getByRole("group", { name: "Page viewport" }));
  console.log(
    "PASS offline help focus and page status across failed reads and retry at 200% text.",
  );
  await page.evaluate(() => (window.mappingError = true));
  await page.keyboard.press("ArrowRight");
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
    [true, true, [1, 3, 1, 3, 4, 1, 4, 3, 3, 3, 4, 4]],
  );
  assert.deepEqual(errors, []);
  assert.ok(!logs.join("").includes("private-"));
}
