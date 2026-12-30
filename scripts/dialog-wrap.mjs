import assert from "node:assert/strict";

// Start at the close control. Exercise Radix's wrap in both directions.
export async function checkDialogWrap(page, close, last, endItem) {
  await close.focus();
  for (const [key, expected] of [["Shift+Tab", last], ["Tab", close]]) {
    await page.keyboard.press(key);
    assert(await expected.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight;
    }), String(expected) + " offscreen or unfocused after " + key);
    // A focused scroll container may fit onscreen while its contents are
    // unreachable. Scroll it before checking Tab back to the first control.
    if (key === "Shift+Tab" && endItem) {
      await page.keyboard.press("End");
      await page.waitForFunction((item) => {
        const box = item.getBoundingClientRect();
        const list = document.activeElement;
        const bounds = list.getBoundingClientRect();
        return list.contains(item) && list.scrollTop > 0 &&
          box.top >= bounds.top && box.bottom <= bounds.bottom &&
          box.left >= 0 && box.right <= innerWidth;
      }, await endItem.elementHandle());
    }
  }
}
