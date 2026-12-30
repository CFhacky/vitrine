// VITRINE_BROWSER=chromium node scripts/text-search-browser.mjs --ocr-keyboard-series
// Repeat with --ocr-keyboard-chapter for failure, stop and retry across both pages.
import assert from "node:assert/strict";

export async function checkKeyboardSeries(page, { panel, query, search, recognize, summary, modelGate, chapterRetry }) {
  const press = (key) => page.keyboard.press(key);
  async function check(item, label, focused = true) {
    const result = await item.evaluate(async (el) => {
      // Wait for layout and any ResizeObserver notifications.
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const { top, bottom, left, right } = el.getBoundingClientRect();
      return { focused: el === document.activeElement, top, bottom, left, right };
    });
    assert((!focused || result.focused) && result.top >= -1 && result.bottom <= 241 &&
      result.left >= -1 && result.right <= 321, label + " " + JSON.stringify(result));
  }
  async function start(first = false) {
    await check(query, "search field");
    await press("Tab");
    if (first && !chapterRetry) await press("Space"); // Limit recognition to the current page.
    await press("Tab");
    await press("Tab");
    await check(recognize, "recognize");
    if (chapterRetry) await confirmChapter();
    await press("Enter");
  }
  async function confirmChapter() {
    await press("Tab");
    const disclosure = panel.getByText("Recognize chapter text", { exact: true });
    await check(disclosure, "chapter summary");
    await press("Enter");
    await panel.getByText(/Process 2 pages in this chapter using English/).waitFor();
    await press("Tab");
    await check(panel.getByRole("button", { name: "Start chapter recognition" }), "chapter confirmation");
  }
  // The first request for the real bundled language model returns HTTP 503.
  await start(true);
  const failure = panel.getByRole("alert");
  await failure.waitFor();
  assert.match(await failure.innerText(), /Recognition failed/);
  await check(failure, "failure");
  await press("Tab");
  await check(recognize, "retry");
  if (chapterRetry) await confirmChapter();
  await Promise.all([
    page.context().waitForEvent("request", {
      predicate: (request) => new URL(request.url()).pathname.endsWith(".gz"),
      timeout: 30000,
    }),
    press("Enter"),
  ]);
  const load = panel.getByText("Loading local English model");
  await load.waitFor();
  await check(panel.getByRole("button", { name: "Cancel recognition" }), "cancel");
  await check(load, "model progress", false);
  if (chapterRetry) {
    await press("Enter");
    const stopped = panel.getByText("Recognition cancelled. 0 pages saved.");
    await stopped.waitFor();
    await check(query, "search after cancel");
    modelGate.resolve();
    await start();
    await panel.getByText("Chapter recognition finished. 2 pages saved.").waitFor();
    await check(query, "search after chapter retry");
    for (const text of ["MOON VALLEY", "NIGHT FALLS"]) {
      await query.fill(text.toLowerCase());
      assert.equal(await panel.locator("mark").textContent(), text);
    }
    console.log("PASS chapter OCR failure, stop, retry and two results at 320 × 240 and 200% text.");
    return;
  }
  // Read the selected language while the retry is in flight. Success removes
  // that disclosure and the next keystrokes should enter the search field.
  await press("Shift+Tab");
  await check(summary, "language summary");
  modelGate.resolve();
  await panel.getByText("Recognition finished.").waitFor();
  await check(query, "search after language summary removal");
  await page.keyboard.type("moon valley");
  assert.equal(await panel.locator("mark").textContent(), "MOON VALLEY");
  await press("Escape");
  await panel.waitFor({ state: "hidden" });
  await check(search, "reader command");
  await press("PageDown");
  await page.getByText("2 of 5", { exact: true }).waitFor();
  await press("PageDown");
  await page.getByText("3 of 5", { exact: true }).waitFor();
  await press("Enter");
  await panel.waitFor();
  await start();
  await panel.getByText("Recognition finished.").waitFor();
  await check(query, "search on second page");
  await page.keyboard.type("night falls");
  assert.equal(await panel.locator("mark").textContent(), "NIGHT FALLS");
  await panel.getByText(/19 pages indexed/).waitFor();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
  console.log("PASS OCR failure, retry, progress, language focus recovery and two keyboard searches at 320 × 240 and 200% text.");
}
