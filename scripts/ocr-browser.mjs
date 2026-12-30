// npm ci && node scripts/ocr-browser.mjs. Uses Chrome or VITRINE_BROWSER=chromium.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".ocr-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><script type="module" src="./entry.ts"></script>',
  );
  await writeFile(
    join(dir, "entry.ts"),
    `
    import { bootCabinet, replaceDamagedImage, undoImageReplacement, savePageText, updatePiece, addPiece, getCabinetSnapshot, pieceBlob } from "../src/lib/cabinet-store";
    import { pageDigest } from "../src/lib/page-digest";
    import { recognizePage } from "../src/lib/local-ocr";
    bootCabinet().then(() => {
      window.test = {replaceDamagedImage, undoImageReplacement, savePageText, updatePiece, addPiece, getCabinetSnapshot, pieceBlob, pageDigest, recognizePage};
    });
  `,
  );
  await build({
    root: dir,
    logLevel: "error",
    configFile: false,
    resolve: { alias: { "@": join(root, "src") } },
  });
  browser = await launchFixtureBrowser();
  const context = await browser.newContext({ serviceWorkers: "block", offline: process.env.VITRINE_BROWSER !== "firefox" });
  const errors = [],
    paths = new Set();
  // Intercept the worker's own requests too. No server, external model, or warm cache.
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== origin ||
      !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
    ) {
      errors.push(`Unexpected request: ${url.origin}${url.pathname}`);
      return route.abort();
    }
    paths.add(url.pathname);
    return route.fulfill({
      path: join(dir, "dist", url.pathname === "/" ? "index.html" : url.pathname),
    });
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  async function load(reload = false) {
    if (reload) await page.reload();
    else await page.goto(origin);
    await page.waitForFunction(() => !!window.test);
    const { error, pieces } = await page.evaluate(() => window.test.getCabinetSnapshot());
    assert.equal(error, null);
    return pieces;
  }
  assert.deepEqual(await load(), []);
  const { piece, truth } = await page.evaluate(async () => {
    const { pageDigest, addPiece } = window.test;
    const canvas = document.createElement("canvas");
    // Exercise downscaling while keeping the expected coordinates in page units.
    const width = 2000,
      height = 3000;
    canvas.width = width * 1.5;
    canvas.height = height * 1.5;
    const ctx = canvas.getContext("2d");
    ctx.scale(1.5, 1.5);
    ctx.fillStyle = "#fffef9";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#28717a";
    ctx.fillRect(160, 650, 1680, 1660);
    ctx.fillStyle = "#ffd675";
    ctx.beginPath();
    ctx.arc(1280, 1160, 280, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#182835";
    ctx.beginPath();
    ctx.moveTo(160, 2210);
    ctx.lineTo(810, 1210);
    ctx.lineTo(1300, 1960);
    ctx.lineTo(1840, 1620);
    ctx.lineTo(1840, 2310);
    ctx.lineTo(160, 2310);
    ctx.fill();
    // Measure the ink extents before rasterizing. Only the PNG reaches the recognizer.
    ctx.font = "bold 110px sans-serif";
    function word(text, x, y) {
      const m = ctx.measureText(text);
      ctx.fillText(text, x, y);
      return {
        text,
        x: (x - m.actualBoundingBoxLeft) / width,
        y: (y - m.actualBoundingBoxAscent) / height,
        w: (m.actualBoundingBoxLeft + m.actualBoundingBoxRight) / width,
        h: (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) / height,
      };
    }
    const truth = [
      word("MOON", 400, 410),
      word("VALLEY", 800, 410),
      word("NIGHT", 670, 2740),
      word("FALLS", 1090, 2740),
    ];
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const piece = await addPiece({
      blob,
      width: canvas.width,
      height: canvas.height,
      mime: blob.type,
      sourceDigest: await pageDigest(blob),
      title: "Synthetic landscape",
      artist: "",
      tags: [],
      notes: "",
      sourcePage: "",
      imageUrl: "",
      host: "",
      shelfId: "unsorted",
      order: 0,
    });
    return { piece, truth };
  });
  async function recognize(cancel) {
    await page.evaluate((cancel) => {
      const { recognizePage, getCabinetSnapshot } = window.test;
      const controller = new AbortController();
      const events = [];
      const start = performance.now();
      window.outcome = null;
      recognizePage(getCabinetSnapshot().pieces[0], controller.signal, (event) => {
        events.push(event);
        if (cancel && event.startsWith("Recognizing text")) controller.abort();
      }).then(
        () => {
          window.outcome = { events, ms: Math.round(performance.now() - start) };
        },
        (error) => {
          window.outcome = { events, error: error.name, message: error.message };
        },
      );
    }, cancel);
    await page.waitForFunction(() => window.outcome, null, { timeout: 60000 });
    return page.evaluate(() => window.outcome);
  }
  // Refuse a stale digest and never overwrite a native PDF text layer.
  const refusals = await page.evaluate(async (piece) => {
    const outcomes = [];
    for (const patch of [
      { sourceDigest: "f".repeat(64) },
      {
        pageText: {
          digest: piece.sourceDigest,
          source: "pdf",
          boxes: [{ text: "Existing", x: 0, y: 0, w: 0.1, h: 0.1 }],
        },
      },
    ]) {
      try {
        await window.test.recognizePage(
          { ...piece, ...patch },
          new AbortController().signal,
          () => {},
        );
        outcomes.push("unexpected success");
      } catch (error) {
        outcomes.push(error.message);
      }
    }
    return outcomes;
  }, piece);
  assert.match(refusals[0], /checksum/i);
  assert.match(refusals[1], /PDF text/i);
  assert.ok(![...paths].some((path) => path.includes("traineddata")));
  const cancelled = await recognize(true);
  assert.match(cancelled.events.at(-1), /^Recognizing text/);
  assert.equal(cancelled.error, "AbortError", JSON.stringify(cancelled));
  assert.deepEqual(await load(true), [piece]);
  // Cancel after the real write request is queued but before IndexedDB
  // commits it. A cancelled layer must never reappear on the next boot.
  const late = await page.evaluate(async (piece) => {
    const controller = new AbortController();
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const result = put.apply(this, args);
      if (this.name === "pieces") controller.abort();
      return result;
    };
    try {
      await window.test.savePageText(piece, {
        digest: piece.sourceDigest, source: "ocr",
        boxes: [{ text: "CANCELLED", x: 0, y: 0, w: 0.1, h: 0.1 }],
      }, controller.signal);
      return "committed";
    } catch (error) {
      return error.name;
    } finally {
      IDBObjectStore.prototype.put = put;
    }
  }, piece);
  assert.equal(late, "AbortError");
  assert.deepEqual(await load(true), [piece]);
  console.log("PASS cancellation after the OCR write was queued preserved the original after reload.");
  const run = await recognize(false);
  assert.equal(run.error, undefined, JSON.stringify(run));
  assert.ok(run.events.length);
  const [recognized] = await page.evaluate(() => window.test.getCabinetSnapshot().pieces);
  const { pageText, ...metadata } = recognized;
  assert.deepEqual(metadata, piece);
  assert.equal(pageText.source, "ocr");
  assert.equal(pageText.digest, piece.sourceDigest);
  const boxes = pageText.boxes;
  assert.deepEqual(
    boxes.map((box) => box.text),
    truth.map((box) => box.text),
  );
  const overlaps = truth.map((label, index) => {
    const { x, y, w, h } = boxes[index];
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1);
    const intersection =
      Math.max(0, Math.min(x + w, label.x + label.w) - Math.max(x, label.x)) *
      Math.max(0, Math.min(y + h, label.y + label.h) - Math.max(y, label.y));
    return intersection / (w * h + label.w * label.h - intersection);
  });
  assert.ok(Math.min(...overlaps) > 0.7, JSON.stringify({ boxes, truth }));
  assert.deepEqual(await load(true), [recognized]);
  assert.equal(
    await page.evaluate((id) => window.test.pageDigest(window.test.pieceBlob(id)), piece.id),
    piece.sourceDigest,
  );
  // Two readers can start OCR against the same image in different languages.
  // The later writer must notice the first result even with an unchanged image.
  await assert.rejects(
    page.evaluate(({ before, layer }) => window.test.savePageText(before, {
      ...layer, boxes: [{ ...layer.boxes[0], text: "SECOND JOB" }],
    }), { before: piece, layer: pageText }),
    /Text changed/,
  );
  assert.deepEqual(await load(true), [recognized]);
  // A completed OCR job must not rewrite a page that changed during recognition.
  await assert.rejects(
    page.evaluate(
      (row) =>
        window.test.savePageText({ ...row, imageRevision: "stale" }, {
          ...row.pageText,
          boxes: [{ ...row.pageText.boxes[0], text: "STALE" }],
        }),
      recognized,
    ),
    /Page changed/,
  );
  await page.evaluate((id) => window.test.updatePiece(id, { notes: "Edited after OCR" }), piece.id);
  assert.deepEqual(await load(true), [{ ...recognized, notes: "Edited after OCR" }]);
  assert.equal(
    await page.evaluate((id) => window.test.pageDigest(window.test.pieceBlob(id)), piece.id),
    piece.sourceDigest,
  );
  // OCR on a replacement must not overwrite older searchable layers.
  // Reuse the same green image on two revisions, with different OCR.
  // The intervening unindexed orange revision keeps dormant text.
  const layers = await page.evaluate(async (id) => {
    const { getCabinetSnapshot, replaceDamagedImage, savePageText } = window.test;
    const current = () => getCabinetSnapshot().pieces.find((row) => row.id === id);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext("2d");
    const history = [current().pageText];
    for (const color of ["blue", "green", "orange", "green"]) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 16, 16);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const file = new File([blob], "repair.png", { type: "image/png" });
      await replaceDamagedImage(current(), current().sourceDigest, file);
      if (color === "orange") {
        history.push(null);
        continue;
      }
      const next = {
        source: color === "blue" ? "pdf" : "ocr", digest: current().sourceDigest,
        boxes: [{ text: color + history.length, x: 0, y: 0, w: 1, h: 1 }],
      };
      await savePageText(current(), next);
      if (history.length === 4) {
        const retry = { ...next, boxes: [{ ...next.boxes[0], text: "retry" }] };
        await savePageText(current(), retry);
        history.push(retry);
      } else history.push(next);
    }
    return history;
  }, piece.id);
  assert.equal(layers[2].digest, layers[4].digest, "Expected identical repeated PNGs");
  for (const layer of layers.reverse()) {
    const [row] = await load(true);
    assert.deepEqual(row.sourceDigest === row.pageText?.digest ? row.pageText : null, layer);
    if (row.imageRevision)
      await page.evaluate(() => window.test.undoImageReplacement(window.test.getCabinetSnapshot().pieces[0]));
  }
  console.log("PASS prior text layers restored across four repairs and reloads.");
  if (process.env.VITRINE_OCR_PAGES) {
    const { exerciseSeries } = await import("./ocr-series.mjs");
    await exerciseSeries(page, load, Number(process.env.VITRINE_OCR_PAGES));
  }
  if (process.argv.includes("--interrupt-series")) {
    const { exerciseInterruptions } = await import("./ocr-interruptions.mjs");
    await exerciseInterruptions(page, load, Number(process.env.VITRINE_INTERRUPT_PAGES ?? 12));
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      words: boxes.length,
      minIoU: Math.min(...overlaps),
      ms: run.ms,
      assets: [...paths],
    }),
  );
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}
