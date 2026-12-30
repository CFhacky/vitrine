// node scripts/text-search-browser.mjs --chapter-ocr --chapter-race
// Reuse the offline Reader profile seeded by text-search-browser.mjs.
// Ash chapter one has a blank layer on page one, a stale digest on page
// three and three current PDF pages. Other chapters must remain untouched.
import assert from "node:assert/strict";

export async function exerciseChapter(page, panel, query) {
  const button = (name) => panel.getByRole("button", { name, exact: true });
  const start = button("Recognize 2 pages in this chapter");
  const only = panel.getByRole("checkbox", { name: /Only pages read/ });
  await only.check();
  assert.equal(await start.count(), 0);
  await only.uncheck();
  await start.waitFor();

  const snapshot = () => page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const rows = db.transaction("pieces").objectStore("pieces").getAll();
        rows.onerror = () => reject(rows.error);
        rows.onsuccess = () => resolve(Object.fromEntries(rows.result.map(({ id, pageText, sourceDigest }) =>
          [id, { pageText, sourceDigest }])));
      });
    } finally {
      db.close();
    }
  });
  const before = await snapshot();
  // Delay only the second image, after the first write has committed.
  await page.evaluate(() => {
    const decode = window.createImageBitmap;
    let remaining = 2;
    window.createImageBitmap = async (...args) => {
      if (--remaining === 0) {
        window.createImageBitmap = decode;
        await new Promise((resolve) => { window.resumeChapter = resolve; });
      }
      return decode(...args);
    };
  });
  await start.press("Enter");
  await page.waitForFunction(() => !!window.resumeChapter, null, { timeout: 90000 });
  const cancel = button("Cancel recognition");
  assert(await cancel.evaluate((el) => el === document.activeElement));
  assert(await only.isDisabled());
  if (process.argv.includes("--chapter-race")) {
    const peer = await page.context().newPage();
    await peer.goto(page.url());
    await peer.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    const layer = await peer.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("vitrine");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const page = await new Promise((resolve, reject) => {
          const req = db.transaction("pieces").objectStore("pieces").get("Ash13");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        page.blob = new Blob([await page.blob.arrayBuffer()], { type: page.blob.type });
        page.pageText = {
          source: "ocr", digest: page.sourceDigest,
          boxes: [{ text: "PEER", x: 0, y: 0, w: 1, h: 1 }],
        };
        const tx = db.transaction("pieces", "readwrite");
        tx.objectStore("pieces").put(page);
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
        return page.pageText;
      } finally {
        db.close();
      }
    });
    await peer.close();
    await page.evaluate(() => window.resumeChapter());
    const problem = panel.getByRole("alert");
    await problem.waitFor({timeout: 90000});
    assert.match(await problem.innerText(), /Stopped at page 3. 1 saved. Text changed during recognition/);
    assert(await problem.evaluate((el) => el === document.activeElement));
    await page.reload();
    const after = await snapshot();
    assert.equal(after.Ash11.pageText.source, "ocr");
    assert.deepEqual(after.Ash13.pageText, layer);
    for (const id of Object.keys(before))
      if (id !== "Ash11" && id !== "Ash13") assert.deepEqual(after[id], before[id]);
    console.log("PASS chapter OCR stopped at peer update, retained both results and focused recovery.");
    return;
  }
  await cancel.press("Enter");
  await page.evaluate(() => window.resumeChapter());
  await panel.getByText("Recognition cancelled. 1 saved.", { exact: true }).waitFor();
  const retry = button("Recognize 1 page in this chapter");
  assert(await retry.evaluate((el) => el === document.activeElement));
  const halfway = await snapshot();
  assert.equal(halfway.Ash11.pageText.source, "ocr");
  assert.deepEqual(halfway.Ash13, before.Ash13);
  await retry.press("Enter");
  await panel.getByText("Chapter finished. 1 saved.", { exact: true }).waitFor({ timeout: 90000 });
  assert(await query.evaluate((el) => el === document.activeElement));
  await query.fill("Moon valley");
  await panel.getByText(/1 matching page ·/).waitFor();
  await page.reload();
  const after = await snapshot();
  assert.deepEqual(after.Ash11, halfway.Ash11);
  assert.equal(after.Ash13.pageText.source, "ocr");
  assert.equal(after.Ash13.pageText.digest, before.Ash13.sourceDigest);
  for (const id of Object.keys(before))
    if (id !== "Ash11" && id !== "Ash13") assert.deepEqual(after[id], before[id]);
  console.log("PASS chapter OCR scope, stop after first save, resume just the stale page, search and cold readback.");
}
