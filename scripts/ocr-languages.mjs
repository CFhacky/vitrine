// Optional. Supply local, uncompressed tessdata_fast 4.1.0 files. No downloads.
// VITRINE_BROWSER=chromium node scripts/ocr-languages.mjs fra.traineddata spa.traineddata
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import { build } from "vite";

const [fra, spa] = process.argv.slice(2);
if (!fra || !spa) throw Error("Supply the French and Spanish .traineddata files in that order.");
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".ocr-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><input type="file"><script type="module" src="./entry.ts"></script>',
  );
  await writeFile(
    join(dir, "entry.ts"),
    `
    import { bootCabinet, addPiece, getCabinetSnapshot, pieceBlob } from "../src/lib/cabinet-store";
    import { pageDigest } from "../src/lib/page-digest";
    import { identifyModel, recognizePage } from "../src/lib/local-ocr";
    bootCabinet().then(() => {
      window.test = {addPiece, getCabinetSnapshot, pieceBlob, pageDigest, identifyModel, recognizePage};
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
  const context = await browser.newContext({
    serviceWorkers: "block",
    offline: process.env.VITRINE_BROWSER !== "firefox",
  });
  const errors = [],
    paths = new Set();
  // Requests from workers are also confined to this disposable build.
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "blob:") return route.continue();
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
  const expected = [];
  for (const [model, language, mislabel, text] of [
    [fra, "French", "spa.traineddata", "café déjà été"],
    [spa, "Spanish", "fra.traineddata", "niño mañana café"],
  ]) {
    const piece = await page.evaluate(async (text) => {
      const { pageDigest, addPiece } = window.test;
      const canvas = document.createElement("canvas");
      canvas.width = 1500;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "black";
      ctx.font = "96px sans-serif";
      ctx.fillText(text, 90, 200);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      return addPiece({
        blob,
        width: canvas.width,
        height: canvas.height,
        mime: blob.type,
        sourceDigest: await pageDigest(blob),
        title: "Language fixture",
        artist: "",
        tags: [],
        notes: "",
        sourcePage: "",
        imageUrl: "",
        host: "",
        shelfId: "unsorted",
        order: window.test.getCabinetSnapshot().pieces.length,
      });
    }, text);
    const data = await readFile(model);
    const changed = Buffer.from(data);
    changed[changed.length - 1] ^= 1;
    for (const [tampered, buffer] of [
      [true, changed],
      [false, data],
    ]) {
      // Deliberately swap filenames. Only the actual bytes can identify the model.
      await page
        .locator("input")
        .setInputFiles({ name: mislabel, mimeType: "application/octet-stream", buffer });
      if (!tampered) {
        // Overlapping model selection and chapter calls share the verified bytes.
        const counts = await page.evaluate(async () => {
          const file = document.querySelector("input").files[0];
          const read = file.arrayBuffer;
          const digest = crypto.subtle.digest;
          let reads = 0,
            hashes = 0;
          file.arrayBuffer = function () {
            reads++;
            return read.call(this);
          };
          crypto.subtle.digest = function (algorithm, bytes) {
            if (bytes.byteLength === file.size) hashes++;
            return digest.call(this, algorithm, bytes);
          };
          try {
            const inspect = () => window.test.identifyModel(file);
            const models = await Promise.all([inspect(), inspect()]);
            for (let i = 0; i < 12; i++) models.push(await inspect());
            return {
              reads,
              hashes,
              same: models.every(({ data }) => data === models[0].data),
              language: models[0].label,
            };
          } finally {
            delete file.arrayBuffer;
            crypto.subtle.digest = digest;
          }
        });
        assert.deepEqual(counts, { reads: 1, hashes: 1, same: true, language });
      }
      const outcome = await page.evaluate(async (piece) => {
        const file = document.querySelector("input").files[0];
        const progress = [];
        try {
          await window.test.recognizePage(
            piece,
            new AbortController().signal,
            (msg) => progress.push(msg),
            file,
          );
        } catch (error) {
          return { error: error.message, progress };
        }
        return { progress };
      }, piece);
      const row = await page.evaluate(
        (id) => window.test.getCabinetSnapshot().pieces.find((p) => p.id === id),
        piece.id,
      );
      if (tampered) {
        assert.match(outcome.error ?? "", /unrecognized OCR model/i);
        assert.deepEqual(outcome.progress, []);
        assert.deepEqual(row, piece);
        continue;
      }
      assert.equal(outcome.error, undefined, JSON.stringify(outcome));
      assert.ok(outcome.progress.includes("Loading local " + language + " model"));
      assert.equal(row.pageText.source, "ocr");
      assert.equal(row.pageText.digest, piece.sourceDigest);
      const words = row.pageText.boxes.map((box) => box.text.normalize("NFC"));
      assert.deepEqual(words, text.split(" "));
      expected.push(row);
      console.log("PASS local model by digest, tamper rejected:", words.join(" "));
    }
  }
  const restored = await load(true);
  assert.equal(restored.length, expected.length);
  for (const row of expected) {
    assert.deepEqual(
      restored.find((p) => p.id === row.id),
      row,
    );
    assert.equal(
      await page.evaluate((id) => window.test.pageDigest(window.test.pieceBlob(id)), row.id),
      row.sourceDigest,
    );
  }
  assert.deepEqual(errors, []);
  assert.ok(![...paths].some((path) => path.includes("traineddata")), "Unexpected model fetch");
  console.log("PASS reload, original image digests and no remote requests or model fetches.");
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
