import assert from "node:assert/strict";

// Reopen one disposable profile in a new process after saving and again
// after deleting. A React remount would not detect persistence errors.
export async function checkPrintRestart(page, restart) {
  const button = name => page.getByRole("button", { name, exact: true });
  const press = name => button(name).press("Enter");
  const picker = name => page.getByRole("combobox", { name, exact: true });
  const title = () => page.getByLabel("Volume title");
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("vitrine-studio-v1")));
  const settings = {
    "PDF paper": "B5",
    Orientation: "auto",
    "Minimum margin": "15",
    "Duplex binding": "right",
    "Extra inner margin": "5",
  };
  async function checkBook() {
    assert.equal(await title().inputValue(), "Collected");
    for (const [name, value] of Object.entries(settings)) {
      const field = picker(name);
      assert.equal(await field.inputValue(), value, name);
      if (["PDF paper", "Orientation", "Duplex binding"].includes(name)) {
        await field.focus();
        assert(await field.evaluate(el => {
          const text = el.nextElementSibling;
          const rect = text.getBoundingClientRect();
          return text.innerText === el.selectedOptions[0].text && rect.height > 0 &&
            rect.top >= -1 && rect.bottom <= innerHeight + 1 && text.scrollWidth <= text.clientWidth;
        }), name + " readout after restart");
      }
    }
  }
  async function reopen() {
    page = await restart();
    await page.setViewportSize({ width: 320, height: 240 });
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await press("Studio");
    await picker("Saved volumes").waitFor();
  }
  await press("Studio");
  await title().fill("Collected");
  await press("Add Chapter 1");
  for (const [name, value] of Object.entries(settings)) await picker(name).selectOption(value);
  await press("Save volume");
  await picker("Saved volumes").selectOption("");
  await title().fill("Proof");
  await press("Add Chapter 2");
  await picker("PDF paper").selectOption("Letter");
  await press("Save volume");
  const before = await saved();
  assert.deepEqual(before.map(row => row.title), ["Proof", "Collected"]);
  await reopen();
  assert.deepEqual(await saved(), before);
  assert.equal(await title().inputValue(), "Proof");
  assert.equal(await picker("PDF paper").inputValue(), "Letter");
  page.once("dialog", dialog => dialog.accept());
  await press("Delete volume");
  await page.getByText("Volume deleted.").waitFor();
  assert(await picker("Saved volumes").evaluate(el => {
    const box = el.getBoundingClientRect();
    return document.activeElement === el && box.top >= 0 && box.bottom <= innerHeight;
  }), "Remaining volume picker hidden after deletion");
  await checkBook();
  await reopen();
  assert.deepEqual(await saved(), before.slice(1));
  await checkBook();
  console.log("PASS two Chromium restarts, exact saved volumes, deletion focus and five print settings at 200% text.");
}
