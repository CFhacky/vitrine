// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/offline-book-browser.mjs
import assert from "node:assert/strict";
import { build } from "vite";
import { fileURLToPath } from "node:url";
import { withOfflineFixture } from "./offline-fixture.mjs";
import { checkOfflineOrientation } from "./offline-orientation.mjs";

await withOfflineFixture(async (page, fixture) => {
  const bundle = await build({
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL("../src/desktop/offline-renderer.ts", import.meta.url)),
        formats: ["iife"],
        name: "renderer",
      },
    },
  });
  const result = Array.isArray(bundle) ? bundle[0] : bundle;
  await page.addScriptTag({ content: result.output[0].code });
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    const ctx = canvas.getContext("2d");
    const create = window.createImageBitmap;
    const close = ImageBitmap.prototype.close;
    const live = new Set();
    window.stats = { peak: 0, live: 0, decoded: 0 };
    // Delay completion of a real decode. Observe the browser's bitmap
    // lifetime, without substituting fake pixels or using a timer race.
    window.createImageBitmap = async (...args) => {
      const image = await create(...args);
      live.add(image);
      window.stats.decoded++;
      window.stats.live = live.size;
      window.stats.peak = Math.max(window.stats.peak, live.size);
      if (window.hold) {
        window.hold = false;
        await new Promise((resolve) => {
          window.releaseDecode = resolve;
        });
      }
      return image;
    };
    ImageBitmap.prototype.close = function () {
      close.call(this);
      live.delete(this);
      window.stats.live = live.size;
    };
    window.screenState = () => [canvas.width, canvas.height, ...ctx.getImageData(2, 1, 1, 1).data];
    window.reader = window.renderer.createOfflineRenderer(canvas, window.fixtureBlob);
    window.viewPage = async (ordinal) => {
      try {
        await window.reader.show(ordinal);
        return window.screenState();
      } catch (error) {
        return { error: error.name === "AbortError" ? "cancelled" : error.message };
      }
    };
  });
  const view = (ordinal) => page.evaluate((ordinal) => window.viewPage(ordinal), ordinal);
  assert.deepEqual(await view(1), [3, 2, 255, 0, 0, 255]);
  assert.deepEqual(await view(2), { error: "offline" });
  assert.deepEqual(await view(3), [3, 2, 0, 0, 255, 255]);
  assert.deepEqual(await view(4), [4096, 2, 0, 255, 0, 255]);
  for (const ordinal of [5, 6]) {
    assert.deepEqual(await view(ordinal), { error: "unavailable" });
    assert.deepEqual(await page.evaluate(() => window.screenState()), [0, 0, 0, 0, 0, 0]);
  }
  assert.deepEqual(await view(7), [3, 2, 255, 0, 0, 255]);
  for (const bad of [0, 8, 1.5, "1", "private-2.png", { revision: 1 }])
    assert.deepEqual(await page.evaluate((value) => window.readFixturePage(value), bad), {
      error: "invalid",
    });
  assert.deepEqual(await page.evaluate(() => window.readFixturePage(1, 2)), { error: "invalid" });
  await page.evaluate(() => {
    document.body.append(document.createElement("iframe"));
  });
  const [child] = page.mainFrame().childFrames();
  assert.deepEqual(await child.evaluate(() => window.readFixturePage(1)), { error: "invalid" });
  const delayDecode = async (ordinal) => {
    await page.evaluate((n) => {
      window.hold = true;
      window.releaseDecode = null;
      window.pending = window.viewPage(n);
    }, ordinal);
    await page.waitForFunction(() => !!window.releaseDecode, null, { timeout: 10000 });
  };
  await delayDecode(1);
  const turns = await page.evaluate(async () => {
    const queued = Array.from({ length: 12 }, () => window.viewPage(1));
    const latest = window.viewPage(3);
    window.releaseDecode();
    const skipped = await Promise.all([window.pending, ...queued]);
    return {
      skipped: skipped.filter((r) => r.error === "cancelled").length,
      latest: await latest,
      stats: window.stats,
    };
  });
  assert.equal(turns.skipped, 13);
  assert.deepEqual(turns.latest, [3, 2, 0, 0, 255, 255]);
  assert.deepEqual(turns.stats, { peak: 1, live: 0, decoded: 6 });
  await page.evaluate(() => window.reader.cancel());
  assert.deepEqual(await page.evaluate(() => window.screenState()), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(await view(1), [3, 2, 255, 0, 0, 255]);
  assert.deepEqual(await view(0), { error: "Invalid page number." });
  assert.deepEqual(await page.evaluate(() => window.screenState()), [0, 0, 0, 0, 0, 0]);
  await delayDecode(3);
  assert.deepEqual(await view(-1), { error: "Invalid page number." });
  const rejected = await page.evaluate(async () => {
    window.releaseDecode();
    return [await window.pending, window.screenState(), window.stats];
  });
  assert.deepEqual(rejected, [
    { error: "cancelled" },
    [0, 0, 0, 0, 0, 0],
    { peak: 1, live: 0, decoded: 8 },
  ]);
  await fixture.damage();
  assert.deepEqual(await view(1), { error: "unavailable" });
  assert.deepEqual(await view(3), [3, 2, 0, 0, 255, 255]);
  // Close the catalog during an actual disk read. No bytes may arrive.
  fixture.closeOnRead();
  assert.deepEqual(await view(3), { error: "unavailable" });
  await fixture.reopen();
  await delayDecode(3);
  fixture.close();
  const cancelled = await page.evaluate(async () => {
    window.reader.dispose();
    window.releaseDecode();
    return [await window.pending, window.screenState(), window.stats];
  });
  assert.deepEqual(cancelled, [
    { error: "cancelled" },
    [0, 0, 0, 0, 0, 0],
    { peak: 1, live: 0, decoded: 10 },
  ]);
  assert.deepEqual(await view(3), { error: "Offline renderer closed." });
  await checkOfflineOrientation(page);
}, { damagedImages: true });
console.log(
  "PASS disconnected page pixels, reference gap, frame and ordinal validation, GIF and PNG damage isolation, rapid and rejected turns, bitmap release, late read and decode cancellation, zero requests.",
);
