// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/offline-book-browser.mjs
// Test only. A disposable about:blank page receives pixels by ordinal,
// without a native shell, file URLs, HTTP server or persistent registration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { build } from "vite";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { openOfflineBook } from "../src/desktop/offline-book.ts";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const root = await mkdtemp(join(tmpdir(), "vitrine-offline-fixture-"));
const source = join(root, "source"),
  storage = join(root, "managed");
let browser, book;
try {
  browser = await launchFixtureBrowser();
  const page = await browser.newPage({ offline: true });
  let requests = 0;
  page.on("request", () => requests++);
  await page.route("**/*", (route) => route.abort());
  const [red, blue, wide] = (
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 3;
      canvas.height = 2;
      const ctx = canvas.getContext("2d");
      return ["red", "blue", "lime"].map((color) => {
        if (color === "lime") {
          canvas.width = 8192;
          canvas.height = 4;
        }
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        return canvas.toDataURL("image/png").split(",")[1];
      });
    })
  ).map((data) => Buffer.from(data, "base64"));

  await mkdir(source);
  await mkdir(storage);
  await writeFile(join(source, "private-2.png"), red);
  await writeFile(join(source, "private-3.png"), blue);
  await writeFile(join(source, "private-10.png"), blue);
  await writeFile(join(source, "private-11.png"), wide);
  // The GIF's real frame is 3×2. Some decoders enlarge a forged 1×1
  // canvas to match it. Others tolerate a PNG missing its final IEND.
  const gif = Buffer.from("R0lGODdhAwACAIEAAP8AAAAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7", "base64");
  const undersized = Buffer.from(gif);
  undersized.writeUInt16LE(1, 6);
  undersized.writeUInt16LE(1, 8);
  await writeFile(join(source, "private-12.gif"), undersized);
  await writeFile(join(source, "private-13.png"), red.subarray(0, -12));
  await writeFile(join(source, "private-14.gif"), gif);
  const writer = await openLocalLibrary(storage, source);
  try {
    await writer.ingest(["private-10.png", "private-2.png", "private-11.png"], "copy");
    await writer.ingest(["private-3.png"], "reference");
    await writer.ingest(["private-12.gif", "private-13.png", "private-14.gif"], "copy");
  } finally {
    writer.close();
  }
  await rm(source, { recursive: true });
  book = await openOfflineBook(storage);
  assert.deepEqual(
    book.pages.map((p) => p.requiresSource),
    [false, true, false, false, false, false, false],
  );

  // Only this top frame, only one numeric ordinal. No arbitrary paths,
  // revision IDs, host exceptions or encoded filesystem metadata.
  let closeDuringRead = false;
  await page.exposeBinding("readFixturePage", async ({ frame }, ...args) => {
    const [n] = args;
    if (
      frame !== page.mainFrame() ||
      frame.url() !== "about:blank" ||
      args.length !== 1 ||
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > book.pages.length
    )
      return { error: "invalid" };
    if (book.pages[n - 1].requiresSource) return { error: "offline" };
    try {
      const pending = book.read(n);
      if (closeDuringRead) book.close();
      const { mime, bytes } = await pending;
      return { mime, data: bytes.toString("base64") };
    } catch {
      return { error: "unavailable" };
    }
  });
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
    window.reader = window.renderer.createOfflineRenderer(canvas, async (ordinal) => {
      const response = await window.readFixturePage(ordinal);
      if (response.error) throw Error(response.error);
      if (
        Object.keys(response).sort().join() !== "data,mime" ||
        response.mime !== (ordinal === 7 ? "image/gif" : "image/png")
      )
        throw Error("Unexpected fixture response");
      const bytes = Uint8Array.from(atob(response.data), (char) => char.charCodeAt(0));
      return new Blob([bytes], { type: response.mime });
    });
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
  const digest = createHash("sha256").update(red).digest("hex");
  await writeFile(join(storage, "objects", digest), blue);
  assert.deepEqual(await view(1), { error: "unavailable" });
  assert.deepEqual(await view(3), [3, 2, 0, 0, 255, 255]);
  // Close the catalog during an actual disk read. No bytes may arrive.
  closeDuringRead = true;
  assert.deepEqual(await view(3), { error: "unavailable" });
  closeDuringRead = false;
  book = await openOfflineBook(storage);
  await delayDecode(3);
  book.close();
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
  assert.equal(requests, 0);
  console.log(
    "PASS disconnected page pixels, reference gap, frame and ordinal validation, GIF and PNG damage isolation, rapid and rejected turns, bitmap release, late read and decode cancellation, zero requests.",
  );
} finally {
  book?.close();
  await browser?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
