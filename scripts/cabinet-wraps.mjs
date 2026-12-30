import assert from "node:assert/strict";
import { checkDialogWrap } from "./dialog-wrap.mjs";

// A focus trap can pass membership checks while its destination sits
// several screens outside the dialog. Test both edges with real key events.
export async function checkCabinetWraps(page) {
  await page.setViewportSize({ width: 320, height: 240 });
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const open = (name) => button(name).press("Enter");
  const modal = async (name, first, last) => {
    await open(name);
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    if (name === "Inspect") {
      await checkPointerFocus(page);
      await page.setViewportSize({ width: 320, height: 240 });
      await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    }
    await checkDialogWrap(page, typeof first === "string" ? button(first) : first, button(last));
    assert.ok(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      name + " overflow",
    );
    await page.keyboard.press("Escape");
    await button(name).waitFor();
    console.log("PASS visible focus in", name);
  };
  await modal("Read later", "Close reading list", "Add chapter");
  await page.locator(".vt-volume").first().press("Enter");
  await modal("Series details", "Close series details", "Cancel");
  await open("All series");
  await open("Start reading");
  await modal("Reading settings", "Zoom out", "Done");
  await modal("Inspect", "Close", "Remove");
  await open("Library");
  await open("Studio");
  await open("Add Chapter 1");
  await button("Export PDF").waitFor();
  await checkDialogWrap(page, button("Close Studio"), button("Export PDF"));
  await modal("Front and back", page.getByLabel(/Front page text/), "Apply text pages");
  await modal("Check pages", "Close review", "Run review");
  await open("Arrange pages in Chapter 1");
  await checkDialogWrap(page, button("Page 1, original 1"), button("Apply order"));
  await open("Page 3, original 3");
  await modal("Crop", page.getByLabel("Top trim (px)"), "Use crop");
  await modal("Insert or replace", page.getByLabel(/Source chapter/), "Insert after");
  console.log("PASS ten library, reader and Studio dialogs with 200% text at 320 px.");
}

// A partially visible text input matches :focus-visible even on a mouse
// press. Keep its visible edge under the pointer throughout activation.
async function checkPointerFocus(page) {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  const field = page.getByLabel("Title", { exact: true });
  const point = await field.evaluate((input) => {
    const dialog = input.closest('[role="dialog"]');
    const top = dialog.getBoundingClientRect().top;
    dialog.scrollTop += input.getBoundingClientRect().bottom - top - 16;
    const rect = input.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: top + 8, start: rect.top, edge: top };
  });
  assert.ok(point.start < point.edge);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  const position = await field.evaluate((input) => input.getBoundingClientRect().top);
  await page.mouse.up();
  assert.ok(await field.evaluate((input) => document.activeElement === input));
  assert.equal(position, point.start, "Inspector field moved during pointer activation");
  await page.keyboard.press("Shift+Tab");
  const close = page.getByRole("button", { name: "Close", exact: true });
  assert.ok(
    await close.evaluate(
      (el) => el === document.activeElement && el.getBoundingClientRect().top >= 0,
    ),
    "Keyboard navigation did not reveal the control above the pointer",
  );
}
