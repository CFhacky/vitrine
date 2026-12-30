// VITRINE_BROWSER=chromium node scripts/text-search-browser.mjs --chapter [--close-search | --idle-error]
// VITRINE_BROWSER=chromium node scripts/text-search-browser.mjs --large-chapter
import assert from "node:assert/strict";

export async function checkChapterOcr(page, panel, requests, extraPages = 0) {
  const toggle = panel.getByText("Recognize chapter text", { exact: true });
  const button = (name) => panel.getByRole("button", { name, exact: true });
  const start = button("Start chapter recognition");
  const cancel = button("Cancel recognition");
  const through = panel.getByRole("checkbox", { name: /Only pages read/ });
  const search = panel.getByRole("searchbox");
  const narrow = async () => {
    await page.setViewportSize({ width: 320, height: 240 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
      document.body.style.fontSize = "1rem";
    });
  };
  const visible = async (field, message = field) => {
    assert.ok(await field.evaluate((el) => el === document.activeElement));
    for (const control of new Set([field, message]))
      assert.ok(await control.evaluate(async (el) => {
        // Rotation and zoom can land on separate layout frames.
        for (let i = 0; i < 12; i++) {
          await new Promise(requestAnimationFrame);
          const box = el.getBoundingClientRect();
          if (box.top >= -1 && box.bottom <= innerHeight + 1 && box.height > 0) return true;
        }
        return false;
      }), String(control) + " outside chapter OCR viewport");
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
  };
  await narrow();
  const original = await inspect(page);
  assert.equal(Object.keys(original).length, 20);
  await panel.getByText(14 + extraPages + " pages indexed").waitFor();
  await through.check();
  assert.equal(await toggle.count(), 0);
  await through.uncheck();
  await toggle.press("Enter");
  await panel.getByText(/Process 4 pages/).waitFor();
  const hint = await start.getAttribute("aria-describedby");
  const description = () =>
    panel
      .locator("p")
      .evaluateAll((items, id) => items.find((p) => p.id === id)?.textContent, hint);
  assert.match(await description(), /Process 4 pages.*English.*Closing search/);
  if (process.argv.includes("--idle-error")) {
    await interruptIdleWorker(page, start);
    const done = panel.getByText(
      "Chapter recognition finished. 3 pages saved. No text found on 1 page.",
    );
    await done.waitFor({ timeout: 60000 });
    await visible(search, done);
    await page.reload();
    const saved = await inspect(page);
    checkChapterWrites(original, saved);
    assert.equal(saved.Ash12.layer.boxes[0].text, "ORANGE");
    assert.equal(saved.Ash14.layer.boxes[0].text, "GREEN");
    assert.equal(requests(), 2);
    console.log(
      "PASS failed idle OCR worker retired, resumed with a fresh model and preserved all 20 originals.",
    );
    return;
  }
  const closeSearch = process.argv.includes("--close-search");
  const picker = panel.getByLabel("Local language model");
  if (closeSearch) {
    await panel.getByText("OCR language · English").press("Enter");
    await page.keyboard.press("Tab");
    await visible(picker);
    await picker.setInputFiles({
      name: "private-model-test.traineddata",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(1130365),
    });
    const invalid = panel.getByText(/Unrecognized OCR model/);
    await invalid.waitFor();
    await visible(picker, invalid);
    assert(await start.isDisabled());
    assert.match(await description(), /Choose a verified language file or use English/);
    assert.equal(requests(), 0);
    assert.doesNotMatch(await panel.innerText(), /private-model-test/);
    await button("Use English").press("Enter");
    assert.equal(await picker.evaluate((el) => el.files.length), 0);
    assert(await picker.evaluate((el) => el === document.activeElement));
    assert(await start.isEnabled());
    assert.match(await description(), /Process 4 pages.*English/);
  } else {
    // Fail once before any model request. The failure must stay readable
    // after rotation and let the reader restart without reloading.
    await page.evaluate(() => {
      const decode = window.createImageBitmap;
      window.createImageBitmap = async () => {
        window.createImageBitmap = decode;
        throw new DOMException("private-fixture/page.png", "InvalidStateError");
      };
    });
    await start.press("Enter");
    const problem = panel.getByRole("alert");
    await problem.waitFor();
    assert.match(await problem.innerText(), /Stopped on page 1. 0 pages saved./);
    assert.doesNotMatch(await panel.innerText(), /private-fixture/);
    await page.setViewportSize({ width: 568, height: 320 });
    await visible(problem);
    await narrow();
    await visible(problem);
    await toggle.press("Enter");
    assert.equal(requests(), 0);
  }
  // Hold the real second result before delivery to the app. The same
  // worker must be retired on cancel, even with the model already loaded.
  await page.evaluate(() => {
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        let page = 0;
        this.addEventListener("message", (event) => {
          const { action, status } = event.data;
          if (action === "recognize" && status === "resolve" && ++page === 2) {
            event.stopImmediatePropagation();
            window.heldResult = true;
          }
        });
      }
    };
  });
  if (extraPages) await search.fill("moon valley");
  const started = performance.now();
  await start.press("Enter");
  await page.waitForFunction(() => window.heldResult, null, { timeout: 60000 });
  assert.equal(requests(), 1);
  await panel.getByText(/Page 2 .*2 of 4/).waitFor();
  assert.equal(await through.isDisabled(), true);
  const progress = panel.getByText(/Page 2 .*2 of 4/);
  await visible(cancel, progress);
  await page.setViewportSize({ width: 568, height: 320 });
  await visible(cancel, progress);
  await narrow();
  await visible(cancel, progress);
  if (closeSearch) {
    assert(await picker.isDisabled());
    const workers = page.workers().filter((worker) => worker.url().includes("worker.min"));
    assert.equal(workers.length, 1);
    await Promise.all([
      workers[0].waitForEvent("close", { timeout: 5000 }),
      button("Close text search").press("Enter"),
    ]);
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-label") === "Search page text",
    );
    await page.keyboard.press("Enter");
    await panel.getByText("OCR language · English").waitFor();
    assert.equal(await picker.evaluate((el) => el.files.length), 0);
    await panel.getByText(15 + extraPages + " pages indexed").waitFor();
  } else {
    await cancel.press("Enter");
    const cancelled = panel.getByText("Recognition cancelled. 1 page saved.");
    await cancelled.waitFor();
    await visible(search, cancelled);
  }
  assert(await search.evaluate((el) => el === document.activeElement));
  const partial = await inspect(page);
  assert.equal(partial.Ash11.source, "ocr");
  assert.equal(partial.Ash12.source, undefined);
  const stress = extraPages > 0 && !closeSearch;
  if (stress) {
    console.log(
      "Chapter OCR cancellation checkpoint (ms)",
      Math.round(performance.now() - started),
    );
    await checkCorrections(page, panel, start, search, toggle);
    await visible(panel.getByRole("alert"));
  }
  await page.reload();
  if (closeSearch) {
    assert.equal(requests(), 1);
    assert.equal(partial.Ash11.digest, original.Ash11.digest);
    for (const [id, row] of Object.entries(original))
      if (id !== "Ash11") assert.deepEqual(partial[id], row);
    assert.deepEqual(await inspect(page), partial);
    console.log(
      "PASS invalid model blocked, English restored, closing search stopped the held worker and preserved one layer and all 20 originals after reload.",
    );
    return;
  }
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await narrow();
  await page.getByRole("button", { name: "Search page text" }).click();
  await toggle.press("Enter");
  if (stress) {
    await search.fill("peer record");
    await panel.getByText(/1 matching page · /).waitFor();
    await search.fill("orange");
    await panel.getByText(/0 matching pages · /).waitFor();
  }
  await panel.getByText(stress ? /Process 2 pages/ : /Process 3 pages/).waitFor();
  await start.press("Enter");
  await panel
    .getByText(
      "Chapter recognition finished. " +
        (stress ? "1 page" : "2 pages") +
        " saved. No text found on 1 page.",
    )
    .waitFor({ timeout: 60000 });
  await visible(search, panel.getByText(/Chapter recognition finished/));
  await page.reload();
  const saved = await inspect(page);
  checkChapterWrites(original, saved);
  if (stress) {
    assert.equal(requests(), 3);
    assert.equal(saved.Ash11.layer.boxes[0].text, "CERULEAN");
    assert.equal(saved.Ash11.layer.boxes[0].x, 0.62);
    assert.equal(saved.Ash12.layer.boxes[0].text, "PEER RECORD");
    assert.equal(saved.Ash14.layer.boxes[0].text, "GREEN");
    console.log(
      "PASS 5,000 pages, cancelled OCR, corrected text and highlight, protected peer save and resumed after reload (ms)",
      Math.round(performance.now() - started),
    );
    return;
  }
  assert.deepEqual(saved.Ash11, partial.Ash11);
  assert.equal(requests(), 2);
  console.log(
    "PASS chapter OCR stopped after one save, resumed three pages, skipped stale and saved text, left a blank unindexed and preserved all 20 originals.",
  );
}

function checkChapterWrites(original, saved) {
  for (const [id, row] of Object.entries(original)) {
    assert.equal(saved[id].digest, row.digest);
    if (["Ash11", "Ash12", "Ash14"].includes(id)) assert.equal(saved[id].source, "ocr");
    else assert.deepEqual(saved[id], row);
  }
}

// Pause the second decode after the first page has committed. Throw in
// the real idle worker, then resume only after the app has retired it.
async function interruptIdleWorker(page, start) {
  await page.evaluate(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        window.Worker = NativeWorker;
        this.addEventListener("error", (event) => { window.idleFault = event; }, { once: true });
      }
    };
    const decode = window.createImageBitmap;
    let calls = 0;
    window.createImageBitmap = async (...args) => {
      if (++calls === 2) {
        window.createImageBitmap = decode;
        await new Promise((resolve) => { window.resumeImage = resolve; });
      }
      return decode(...args);
    };
  });
  await start.press("Enter");
  await page.waitForFunction(() => typeof window.resumeImage === "function");
  const workers = page.workers().filter((worker) => worker.url().includes("worker.min"));
  assert.equal(workers.length, 1);
  const [worker] = workers;
  await Promise.all([
    worker.waitForEvent("close", { timeout: 5000 }),
    worker.evaluate(() => {
      setTimeout(() => { throw new Error("Synthetic idle OCR fault"); }, 0);
    }),
  ]);
  assert(await page.evaluate(() => window.idleFault?.defaultPrevented));
  await page.evaluate(() => window.resumeImage());
}

async function checkCorrections(page, panel, start, search, toggle) {
  const correct = (id, text, x) =>
    page.evaluate(([id, text, x]) => window.correctLayer(id, text, x), [id, text, x]);
  await panel.getByText(/1 matching page · /).waitFor();
  await correct("Ash11", "CERULEAN", 0.2);
  await panel.getByText(/0 matching pages · /).waitFor();
  await search.fill("cerulean");
  await panel.getByRole("button", { name: /Preview highlights/ }).click();
  const highlight = panel.getByRole("option");
  assert.equal(await highlight.evaluate((el) => el.style.left), "20%");
  await correct("Ash11", "CERULEAN", 0.62);
  assert.equal(await highlight.evaluate((el) => el.style.left), "62%");

  // Save a competing correction after the chapter plan was captured.
  // Fall back to the offline fixture's normal model delivery.
  await page.context().route(
    /\.gz$/,
    async (route) => {
      await correct("Ash12", "PEER RECORD", 0.1);
      await route.fallback();
    },
    { times: 1 },
  );
  await toggle.press("Enter");
  await start.press("Enter");
  await panel.getByText(/Stopped on page 2.*Text changed/).waitFor({ timeout: 60000 });
}

async function inspect(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const rows = await new Promise((resolve, reject) => {
        // Only inspect the original Ash and Orchard chapters. Stress rows
        // sort after them and should never be materialized a second time.
        const req = db
          .transaction("pieces")
          .objectStore("pieces")
          .getAll(IDBKeyRange.upperBound("Stress", true));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return Object.fromEntries(
        await Promise.all(
          rows.map(async (row) => {
            const digest = Array.from(
              new Uint8Array(await crypto.subtle.digest("SHA-256", await row.blob.arrayBuffer())),
              (b) => b.toString(16).padStart(2, "0"),
            ).join("");
            if (digest !== row.sourceDigest) throw Error("Changed original.");
            return [row.id, { digest, source: row.pageText?.source, layer: row.pageText }];
          }),
        ),
      );
    } finally {
      db.close();
    }
  });
}
