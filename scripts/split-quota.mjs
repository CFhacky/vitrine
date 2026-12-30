// Exercise Chromium's actual quota boundary as in restore-quota.mjs.
// Run between two verified saves in the small, disposable split fixture.
import assert from "node:assert/strict";

export async function checkQuotaRetry(page) {
  const origin = new URL(page.url()).origin;
  assert.equal(origin, "https://vitrine.test");
  const inspect = () =>
    page.evaluate(async () => {
      const dir = await navigator.storage.getDirectory();
      const handle = await dir.getFileHandle("part-study.zip");
      const file = await handle.getFile();
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      return {
        bytes: file.size,
        digest: Array.from(new Uint8Array(digest)),
        history: localStorage.getItem("vitrine-export-history-v1"),
      };
    });
  const prior = await inspect();
  assert.ok(prior.bytes > 1024 * 1024);
  assert.equal(JSON.parse(prior.history).length, 1);
  const downloads = [];
  const observe = (item) => downloads.push(item.suggestedFilename());
  const save = page.getByRole("button", { name: "Stream PDF ZIP64", exact: true });
  const cdp = await page.context().newCDPSession(page);
  const { usage, overrideActive } = await cdp.send("Storage.getUsageAndQuota", { origin });
  assert.equal(overrideActive, false);
  const quotaSize = usage + 768 * 1024;
  page.on("download", observe);
  try {
    await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize });
    assert.equal((await cdp.send("Storage.getUsageAndQuota", { origin })).quota, quotaSize);
    await save.click();
    const alert = page.getByRole("dialog").getByRole("alert");
    await alert.waitFor();
    assert.match(await alert.innerText(), /Not enough space to save ZIP64/);
    assert.ok(await alert.evaluate((el) => el === document.activeElement));
    await save.waitFor();
    assert.deepEqual(await inspect(), prior);
    assert.deepEqual(downloads, []);
  } finally {
    page.off("download", observe);
    await cdp.send("Storage.overrideQuotaForOrigin", { origin });
    await cdp.detach();
  }
  console.log(
    "PASS Chromium quota stopped replacement of", prior.bytes,
    "bytes. Original SHA-256 and history preserved, no alternate download.",
  );
}
