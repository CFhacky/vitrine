import assert from "node:assert/strict";

// Start at the close control. Exercise Radix's wrap in both directions.
export async function checkDialogWrap(page, close, last) {
  await close.focus();
  for (const [key, expected] of [["Shift+Tab", last], ["Tab", close]]) {
    await page.keyboard.press(key);
    assert(await expected.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight;
    }), String(expected) + " offscreen or unfocused after " + key);
  }
}
