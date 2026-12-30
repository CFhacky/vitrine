import assert from "node:assert/strict";

// Deliver host replies in a controlled order. The newest painted page
// owns the warning even when older position writes finish much later.
export async function checkProgress(page, fixture, mountPreview) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("console", (event) => {
    if (/private-321|catalog\.sqlite/.test(event.text())) errors.push("Metadata in console");
  });
  page.setDefaultTimeout(6000);
  await page.setViewportSize({ width: 320, height: 480 });
  await page.evaluate(() => {
    window.calls = [];
    window.replies = [];
    window.fixtureShown = (...args) => {
      window.calls.push(args);
      const reason = new Error("private-321/catalog.sqlite could not be saved");
      if (window.throwSync) throw reason;
      return new Promise((resolve, reject) => {
        window.replies.push((ok) => (ok === null ? reject(reason) : resolve(ok)));
      });
    };
  });
  const mount = async () => {
    await page.evaluate(() => (window.previewClosed = false));
    await mountPreview(page, fixture.pages);
    await page.evaluate(() => (document.body.style.fontSize = "200%"));
    await page.getByRole("img", { name: "Chapter 1 · Page 1" }).waitFor();
  };
  const reply = (index, ok) =>
    page.evaluate(
      async ([i, ok]) => {
        window.replies[i](ok);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      },
      [index, ok],
    );
  const region = page.getByRole("region");
  const warning = page.getByRole("alert");
  const fit = page.getByRole("button", { name: "Fit page" });
  const viewport = page.getByRole("group", { name: "Page viewport" });
  const close = async () => {
    await region.press("Escape");
    await page.waitForFunction(() => window.previewClosed);
  };
  const turn = async (key, count) => {
    await region.press(key);
    await page.waitForFunction((n) => window.calls.length === n, count);
  };
  await mount();
  await turn("End", 2);
  await page.getByRole("button", { name: "Fit width" }).press("Enter");
  await fit.waitFor();
  await viewport.press("?");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await reply(1, null);
  assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)));
  await page.keyboard.press("Escape");
  await warning.waitFor();
  await reply(0, true);
  assert.match(await warning.innerText(), /Progress could not be saved/);
  assert.doesNotMatch(await page.locator("body").innerText(), /private-321|catalog\.sqlite/);
  assert.ok(await viewport.evaluate((el) => el === document.activeElement));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await turn("Home", 3);
  await turn("ArrowRight", 4);
  await reply(3, true);
  await warning.waitFor({ state: "hidden" });
  await reply(2, null);
  assert.equal(await warning.count(), 0);
  await fit.waitFor();
  await turn("End", 5);
  await reply(4, { error: "private-321/catalog.sqlite" });
  await warning.waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /private-321|catalog\.sqlite/);
  await turn("Home", 6);
  await close();
  await reply(5, null);
  assert.equal(await warning.count(), 0);

  await page.evaluate(() => (window.fixtureReadOnly = true));
  await page.setViewportSize({ width: 320, height: 240 });
  await mount();
  await page.waitForFunction(() => {
    const alert = document.querySelector('[role="alert"]');
    const box = alert?.getBoundingClientRect();
    return alert === document.activeElement && box.top >= 0 && box.bottom <= innerHeight;
  });
  await page.keyboard.press("End");
  await page.getByRole("img", { name: "Chapter 2 · Page 2" }).waitFor();
  assert.match(await warning.innerText(), /without saving progress/);
  assert(await region.evaluate((el) => el === document.activeElement));
  await close();
  assert.deepEqual(await page.evaluate(() => window.calls), [[1], [4], [1], [3], [4], [1]]);
  assert.deepEqual(errors, []);

  await page.evaluate(() => {
    window.fixtureReadOnly = false;
    window.throwSync = true;
  });
  await mount();
  assert.deepEqual(errors, [], "A synchronous bridge failure must not escape the preview");
  await warning.waitFor();
  assert.match(await warning.innerText(), /Progress could not be saved/);
  assert.doesNotMatch(await page.locator("body").innerText(), /private-321|catalog\.sqlite/);
  await close();
  assert.deepEqual(errors, []);
}
