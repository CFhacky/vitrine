// Run with node scripts/audit-browser.mjs --storage-gate. Two real React
// consumers must stop editing when either IndexedDB connection is outdated.
import assert from "node:assert/strict";

export async function checkStorageGate(freshCabinet) {
  const paste = (page, url) => page.evaluate((url) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", url);
    // Firefox ignores constructor-supplied ClipboardEvent data.
    const event = new Event("paste", { cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    return window.dispatchEvent(event);
  }, url);
  const stored = (page) => page.evaluate(() => Object.entries(localStorage).sort());
  const check = async (page, guidance) => {
    const alert = page.getByRole("alert");
    await alert.waitFor({ timeout: 5000 });
    assert.match(await alert.innerText(), guidance);
    assert(await alert.evaluate(el => el === document.activeElement));
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.equal(await page.getByRole("button").count(), 1);
    assert.doesNotMatch(await page.locator("body").innerText(), /Start your collection|cabinet is empty|private-fixture/);
    await page.keyboard.press("?");
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.equal(await paste(page, "https://example.invalid/stale"), true, "Stale tab claimed paste");
    await page.keyboard.press("Tab");
    assert(await page.getByRole("button", { name: "Reload Vitrine" }).evaluate(el =>
      el === document.activeElement && el.getBoundingClientRect().bottom <= innerHeight));
  };
  for (const name of ["vitrine", "vitrine-imports"]) {
    const page = await freshCabinet();
    const peer = await freshCabinet(page.context());
    await page.setViewportSize({ width: 320, height: 240 });
    await page.evaluate(() => document.documentElement.style.fontSize = "200%");
    await page.getByRole("button", { name: "Cabinet backup" }).press("Enter");
    await page.getByRole("dialog").waitFor();
    await peer.evaluate(() => { window.holdImport = true; });
    assert.equal(await paste(peer, "https://example.invalid/active"), false);
    await peer.waitForFunction(() => window.pendingImport && localStorage.getItem("vitrine-url"));
    await peer.evaluate(() => localStorage.setItem("vitrine-dismissed", "keep"));
    // A second WebKit process may observe the peer's storage events later.
    await page.waitForFunction(() => localStorage.getItem("vitrine-dismissed") === "keep" &&
      localStorage.getItem("vitrine-url") && localStorage.getItem("vitrine-waiting-v1"));
    const before = await stored(page);
    await peer.evaluate(name => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 2);
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    }), name);
    await check(page, /Library storage changed/);
    await check(peer, /Library storage changed/);
    assert(await peer.evaluate(() => window.pendingImport.aborted));
    assert.deepEqual(await stored(page), before);
    await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
    await check(page, /needs a newer Vitrine/);
    assert.deepEqual(await stored(page), before, "Incompatible startup mutated preferences or queue");
    await page.context().close();
    console.log("PASS", name, "upgrade closed dialogs, aborted active import and blocked stale shortcuts, paste and preference writes.");
  }

  const failed = await freshCabinet();
  await failed.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...options) {
      if (name === "vitrine") throw Error("private-fixture/failed.db");
      return open.call(this, name, ...options);
    };
  });
  await failed.reload();
  await check(failed, /could not open your library/);
  await failed.context().close();
  console.log("PASS cabinet boot failure shows recovery guidance without private diagnostics.");
}
