import assert from "node:assert/strict";
import { checkDialogWrap } from "./dialog-wrap.mjs";

// A focus trap can pass membership checks while its destination sits
// several screens outside the dialog. Test both edges with real key events.
export async function checkCabinetWraps(page) {
  const resize = async (width, height, size) => {
    await page.setViewportSize({ width, height });
    await page.evaluate((size) => (document.documentElement.style.fontSize = size + "%"), size);
  };
  await resize(320, 240, 200);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const open = (name) => button(name).press("Enter");
  const back = async (name, nested = true) => {
    const opener = button(name);
    await opener.waitFor({ state: "hidden" });
    // Wait for the nested Radix layer to register Escape after autofocus.
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await page.keyboard.press("Escape");
    await opener.waitFor();
    if (!nested) return;
    await page.waitForFunction((el) => el === document.activeElement, await opener.elementHandle());
    // The opener must be visible and above any overlays.
    assert.ok(
      await opener.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          el.matches(":focus-visible") &&
          r.top >= -1 &&
          r.bottom <= innerHeight + 1 &&
          r.left >= -1 &&
          r.right <= innerWidth + 1 &&
          el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        );
      }),
      name + " lost visible focus after Escape",
    );
    await page.keyboard.press("Tab");
    assert.ok(
      await page.getByRole("dialog").evaluate((el) => el.contains(document.activeElement)),
      name + " lost keyboard reach",
    );
  };
  const modal = async (name, first, last, nested = false) => {
    await open(name);
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    if (name === "Inspect") {
      await checkPointerFocus(page);
      await resize(320, 240, 200);
    }
    await checkDialogWrap(page, typeof first === "string" ? button(first) : first, button(last));
    assert.ok(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      name + " overflow",
    );
    await back(name, nested);
    console.log("PASS visible focus in", name);
  };
  await open("Keys");
  const guide = page.getByRole("list", { name: "Keyboard shortcuts" });
  await checkDialogWrap(page, button("Close"), guide, guide.locator("kbd").last());
  await back("Keys", false);
  console.log("PASS keyboard access to the final shortcut and back to Close.");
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
  const print = (name) => page.getByRole("combobox", { name, exact: true });
  const checkResize = async (control, width, height) => {
    await resize(width, height, 200);
    await page.evaluate(() => new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    ));
    assert.ok(await control.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el === document.activeElement && box.top >= 0 && box.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), String(control) + " lost visible focus after resizing to " + width);
  };
  const checkChoice = async (name, value) => {
    const field = print(name);
    await field.selectOption(value);
    assert.ok(await field.evaluate((el) => {
      const readout = el.nextElementSibling;
      const rect = readout.getBoundingClientRect();
      return document.activeElement === el && readout.innerText === el.selectedOptions[0].text &&
        rect.height > 0 && rect.top >= -1 && rect.bottom <= innerHeight + 1 &&
        readout.scrollWidth <= readout.clientWidth;
    }), name + " should show the complete selection at 200% text");
  };
  await print("PDF paper").focus();
  // Synthetic 240 × 360 pages with a 10 mm margin. Check actual dimensions
  // and the independently calculated limiting resolution for each trim.
  for (const [paper, label, ppi] of [
    ["JISB5", "JIS B5 · 182 × 257 mm", 38],
    ["JISB6", "JIS B6 · 128 × 182 mm", 56],
    ["Comic", "Comic · 6⅝ × 10¼ in", 41],
  ]) {
    await checkChoice("PDF paper", paper);
    const estimate = await page.getByRole("region", { name: "PDF settings" }).locator("p").innerText();
    assert.equal(estimate, label + ". Each page fits without cropping. Lowest estimated resolution " + ppi + " ppi.");
    assert(await page.locator(".vs-window").evaluate(el => el.scrollWidth <= el.clientWidth));
    console.log("PASS 320×240 at 200% text:", estimate);
  }
  await checkChoice("PDF paper", "B5");
  await page.keyboard.press("Tab"); // Minimum margin
  await page.keyboard.press("Tab");
  await checkChoice("Orientation", "auto");
  await page.keyboard.press("Tab");
  await checkChoice("Duplex binding", "right");
  await page.keyboard.press("Tab");
  const gutter = print("Extra inner margin");
  await checkResize(gutter, 568, 320);
  await checkResize(gutter, 320, 240);
  await button("Close Studio").focus();
  await page.keyboard.press("Shift+Tab");
  await checkResize(button("Export PDF"), 800, 400);
  await checkResize(button("Export PDF"), 320, 240);
  assert.equal(await print("PDF paper").inputValue(), "B5");
  assert.equal(await print("Duplex binding").inputValue(), "right");
  await print("PDF paper").selectOption("image");
  console.log("PASS visible Studio print presets and PDF export focus after rotation at 200% text.");
  await checkDialogWrap(page, button("Close Studio"), button("Export PDF"));
  const sheet = "Arrange pages in Chapter 1";
  await modal("Front and back", page.getByLabel(/Front page text/), "Apply text pages", true);
  await modal("Check pages", "Close review", "Run review", true);
  await open("Export history");
  await back("Export history");
  await open(sheet);
  await checkDialogWrap(page, button("Page 1, original 1"), button("Apply order"));
  await open("Page 3, original 3");
  await modal("Crop", page.getByLabel("Top trim (px)"), "Use crop", true);
  await modal("Insert or replace", page.getByLabel(/Source chapter/), "Insert after", true);
  await back(sheet);
  console.log("PASS eleven library, reader and Studio dialogs with 200% text at 320 px.");

  await resize(1280, 720, 100);
  for (const name of ["Front and back", "Check pages", "Export history"]) {
    await open(name);
    await back(name);
  }
  // Repeat across Studio's breakpoint while each nested editor is open.
  for (const resizeOpen of [false, true]) {
    await open(sheet);
    for (const [name, width] of [
      ["Crop", 701],
      ["Insert or replace", 700],
    ]) {
      await open(name);
      if (resizeOpen) await resize(width, 360, 125);
      await back(name);
    }
    if (resizeOpen) await resize(1280, 720, 100);
    await back(sheet);
  }
  console.log(
    "PASS fifteen nested Escape returns including desktop, mobile and Studio breakpoint changes.",
  );
  await resize(320, 240, 200);
  await open("Save volume");
  const saved = print("Saved volumes");
  await button("Delete volume").waitFor();
  page.once("dialog", (confirm) => confirm.accept());
  await open("Delete volume");
  await page.getByText("Volume deleted.").waitFor();
  assert.equal(await saved.inputValue(), "");
  await checkResize(saved, 320, 240);
  await page.keyboard.press("Tab");
  assert.ok(await print("Series").evaluate(el => el === document.activeElement));
  console.log("PASS Studio returns to the visible volume picker after deleting the last saved volume.");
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
