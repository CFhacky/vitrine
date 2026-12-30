// VITRINE_BROWSER=chromium node scripts/text-search-browser.mjs --chapter [--close-search | --rollover]
import assert from "node:assert/strict";

export async function checkChapterOcr(page, panel, requests, rollover) {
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
  await panel.getByText("14 pages indexed").waitFor();
  await through.check();
  assert.equal(await toggle.count(), 0);
  await through.uncheck();
  if (rollover) return checkRollover(page, panel, requests, original, narrow, visible);
  const closeSearch = process.argv.includes("--close-search");
  if (closeSearch) {
    // On a reread, skip an earlier unread page and a later seen page.
    // The current page qualifies even before it enters the progress log.
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    for (const number of [2, 3, 4]) {
      await page.getByRole("button", { name: "Next page", exact: true }).press("Enter");
      await page.getByText(number + " of 5", { exact: true }).waitFor();
    }
    await page.evaluate(() => {
      const progress = JSON.parse(localStorage.getItem("vitrine-progress"));
      progress.seen = ["Ash11", "Ash15", "Ash21", "Orchard11"];
      localStorage.setItem("vitrine-progress", JSON.stringify(progress));
    });
    await page.getByRole("button", { name: "Search page text" }).press("Enter");
    await search.waitFor();
    await through.press("Space");
    await panel.getByText("0 pages indexed", { exact: true }).waitFor();
  }
  const expected = closeSearch
    ? /Process 2 pages in this chapter within your reading limit using English/
    : /Process 4 pages.*English/;
  await toggle.press("Enter");
  await panel.getByText(expected).waitFor();
  const hint = await start.getAttribute("aria-describedby");
  const description = () =>
    panel
      .locator("p")
      .evaluateAll((items, id) => items.find((p) => p.id === id)?.textContent, hint);
  assert.match(await description(), expected);
  assert.match(await description(), /Closing search/);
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
    assert.match(await description(), expected);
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
    // A short viewport can fit only part of a chapter error. Read from
    // the page number, then verify the full message after rotation.
    await page.setViewportSize({ width: 320, height: 180 });
    await start.press("Enter");
    const problem = panel.getByRole("alert");
    await problem.waitFor();
    assert.match(await problem.innerText(), /Stopped on page 1. 0 pages saved./);
    assert.doesNotMatch(await panel.innerText(), /private-fixture/);
    assert(await problem.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return el === document.activeElement && top >= 0 && top + 40 <= innerHeight;
    }), "The first line of the chapter error must be readable");
    await page.setViewportSize({ width: 568, height: 320 });
    await visible(problem);
    await narrow();
    await visible(problem);
    await toggle.press("Enter");
    assert.equal(requests(), 0);
  }
  await observeChapter(panel, 2);
  await start.press("Enter");
  await page.waitForFunction(() => window.heldResult, null, { timeout: 60000 });
  assert.equal(requests(), 1);
  const progress = panel.getByText(closeSearch ? /Page 4 .*2 of 2/ : /Page 2 .*2 of 4/);
  await progress.waitFor();
  const milestones = closeSearch
    ? ["Page 1 (1 of 2) · 0 saved", "Page 4 (2 of 2) · 1 saved"]
    : ["Page 1 (1 of 4) · 0 saved", "Page 2 (2 of 4) · 1 saved"];
  assert.deepEqual(await page.evaluate(() => window.liveUpdates), milestones);
  assert.equal(await through.isDisabled(), true);
  assert.equal(await through.isChecked(), closeSearch);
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
    await panel.getByText("15 pages indexed").waitFor();
    assert.equal(await through.isChecked(), false);
    console.log("PASS reading limit processed pages 1 and 4 only, stayed locked during OCR and reset on reopen.");
  } else {
    await cancel.press("Enter");
    const cancelled = panel.getByText("Recognition cancelled. 1 page saved.");
    await cancelled.waitFor();
    await visible(search, cancelled);
    const updates = await page.evaluate(() => window.liveUpdates);
    assert.equal(updates.at(-1), "Recognition cancelled. 1 page saved.");
    assert.equal(updates.filter((line) => line.includes("cancelled")).length, 1);
    console.log("PASS chapter live updates", updates);
  }
  assert(await search.evaluate((el) => el === document.activeElement));
  const partial = await inspect(page);
  assert.equal(partial.Ash11.source, "ocr");
  assert.equal(partial.Ash12.source, undefined);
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
  await panel.getByText(/Process 3 pages/).waitFor();
  await start.press("Enter");
  await panel
    .getByText("Chapter recognition finished. 2 pages saved. No text found on 1 page.")
    .waitFor({ timeout: 60000 });
  await visible(search, panel.getByText(/Chapter recognition finished/));
  await page.reload();
  const saved = await inspect(page);
  for (const [id, row] of Object.entries(original)) {
    assert.equal(saved[id].digest, row.digest);
    if (["Ash11", "Ash12", "Ash14"].includes(id)) assert.equal(saved[id].source, "ocr");
    else assert.deepEqual(saved[id], row);
  }
  assert.deepEqual(saved.Ash11, partial.Ash11);
  assert.equal(requests(), 2);
  console.log(
    "PASS chapter OCR stopped after one save, resumed three pages, skipped stale and saved text, left a blank unindexed and preserved all 20 originals.",
  );
}

// Hold one real recognition result before its delivery to the app.
// Count completed jobs across workers, including the held result.
async function observeChapter(panel, holdAt = 0) {
  // Observe updates to live regions, including the index count changing
  // underneath recognition. Actual speech still needs a screen reader.
  await panel.evaluate((sheet, hold) => {
    window.liveUpdates = [];
    new MutationObserver((records) => {
      const changed = new Set();
      for (const { target } of records) {
        const node = target.nodeType === Node.TEXT_NODE ? target.parentElement : target;
        const status = node?.closest('[role="status"]');
        if (status && status.getAttribute("aria-live") !== "off" && status.textContent)
          changed.add(status.textContent);
      }
      window.liveUpdates.push(...changed);
    }).observe(sheet, { subtree: true, characterData: true, childList: true });

    const stats = window.chapterStats = { batches: [], peak: 0, live: 0 };
    const live = new Set();
    let completed = 0;
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        if (!String(args[0]).includes("worker.min")) return;
        live.add(this);
        stats.live = live.size;
        stats.peak = Math.max(stats.peak, live.size);
        const index = stats.batches.push(0) - 1;
        this.addEventListener("message", (event) => {
          const { action, status } = event.data;
          if (action !== "recognize" || status !== "resolve") return;
          stats.batches[index]++;
          if (++completed === hold) {
            event.stopImmediatePropagation();
            window.heldResult = true;
          }
        });
      }
      terminate() {
        live.delete(this);
        stats.live = live.size;
        super.terminate();
      }
    };
  }, holdAt);
}

async function checkRollover(page, panel, requests, original, narrow, visible) {
  const button = (name) => panel.getByRole("button", { name, exact: true });
  const search = panel.getByRole("searchbox");
  const cancel = button("Cancel recognition");
  const begin = async (total, holdAt) => {
    await panel.getByText("Recognize chapter text", { exact: true }).press("Enter");
    await panel.getByText("Process " + total + " pages in this chapter", { exact: false }).waitFor();
    await observeChapter(panel, holdAt);
    await button("Start chapter recognition").press("Enter");
  };
  const readStats = () => page.evaluate(() => ({ ...window.chapterStats, updates: window.liveUpdates }));
  function milestones(numbers, total) {
    let saved = 0;
    return numbers.map((number, i) => {
      const label = "Page " + number + " (" + (i + 1) + " of " + total + ") · " + saved + " saved";
      if (number !== 5) saved++; // blank
      return label;
    });
  }
  function verifyChanges(before, after, changed) {
    assert.equal(Object.keys(after).length, 127);
    for (const [id, row] of Object.entries(before)) {
      assert.equal(after[id].digest, row.digest);
      if (changed.has(id)) {
        assert.equal(after[id].source, "ocr");
        assert.equal(after[id].layer.digest, row.digest);
        assert.ok(after[id].layer.boxes.length > 0);
      } else assert.deepEqual(after[id], row);
    }
  }

  await begin(111, 10);
  await page.waitForFunction(() => window.heldResult, null, { timeout: 60000 });
  const initial = milestones([1, 2, 4, 5, 6, 7, 8, 9, 10, 11], 111);
  assert.deepEqual(await readStats(), { batches: [8, 2], live: 1, peak: 1, updates: initial });
  const progress = panel.getByText(initial.at(-1), { exact: true });
  await visible(cancel, progress);
  await page.setViewportSize({ width: 568, height: 320 });
  await visible(cancel, progress);
  await narrow();
  await visible(cancel, progress);
  const workers = page.workers().filter((worker) => worker.url().includes("worker.min"));
  assert.equal(workers.length, 1);
  await Promise.all([workers[0].waitForEvent("close", { timeout: 5000 }), cancel.press("Enter")]);
  const cancelled = "Recognition cancelled. 8 pages saved. No text found on 1 page.";
  await panel.getByText(cancelled).waitFor();
  await visible(search, panel.getByText(cancelled));
  const stopped = await readStats();
  assert.equal(stopped.live, 0);
  assert.equal(stopped.updates.at(-1), cancelled);
  assert.equal(requests(), 2);
  const partial = await inspect(page);
  verifyChanges(original, partial, new Set([
    "Ash11", "Ash12", "Ash14", "Ash-x-6", "Ash-x-7", "Ash-x-8", "Ash-x-9", "Ash-x-10",
  ]));
  await page.reload();
  assert.deepEqual(await inspect(page), partial);
  console.log("PASS 111 planned, 10 page updates, batches", stopped.batches, cancelled);

  await page.getByRole("button", { name: "Resume", exact: true }).press("Enter");
  await narrow();
  await page.getByRole("button", { name: "Search page text" }).press("Enter");
  await begin(103);
  // A blank scan stays eligible. Retry it first, then the held result and
  // every remaining page. Limit each wait to a single worker's batch.
  const remaining = Array.from({ length: 102 }, (_, i) => i + 11);
  const resumed = milestones([5, ...remaining], 103);
  const started = performance.now();
  for (let i = 0; i < resumed.length; i += 8) {
    await page.waitForFunction((n) => {
      const failure = document.querySelector('.vt-search [role="alert"]');
      if (failure) throw Error(failure.textContent);
      return window.liveUpdates.length > n;
    }, i, { timeout: 60000 });
    const stats = await readStats();
    assert.equal(stats.updates[i], resumed[i]);
    assert.ok(stats.peak <= 1);
    console.log("Resume", stats.updates[i], Math.round(performance.now() - started), "ms");
  }
  const finished = "Chapter recognition finished. 102 pages saved. No text found on 1 page.";
  await panel.getByText(finished).waitFor({ timeout: 60000 });
  await visible(search, panel.getByText(finished));
  const final = await readStats();
  assert.deepEqual(final.updates, [...resumed, finished]);
  assert.deepEqual(final.batches, [...Array(12).fill(8), 7]);
  assert.equal(final.peak, 1);
  assert.equal(final.live, 0);
  assert.equal(requests(), 15);
  await page.reload();
  verifyChanges(partial, await inspect(page), new Set(remaining.map((n) => "Ash-x-" + n)));
  console.log("PASS resumed at pages 5 and 11, 103 page updates, batches", final.batches,
    "peak live", final.peak, "127 originals checked after reload.", finished);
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
        const req = db.transaction("pieces").objectStore("pieces").getAll();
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
