// VITRINE_BROWSER=chromium VITRINE_INTERRUPT_PAGES=36 node --experimental-strip-types scripts/ocr-browser.mjs --interrupt-series
import assert from "node:assert/strict";
import { indexPageText, pageMatcher } from "../src/lib/page-text-search.ts";
import { countWorkers } from "./ocr-series.mjs";

// Alternate real worker cancellation and interrupted writes. Retry in the
// same document to expose leaked handlers and stale recognizer state.
export async function exerciseInterruptions(page, load, count) {
  assert(Number.isInteger(count) && count >= 3 && count <= 500, "Choose 3–500 pages");
  const baseline = await load(true);
  await countWorkers(page);
  const results = [];
  let starts = 0;
  for (let i = 0; i < count; i++) {
    const phase = ["model", "recognition", "write"][i % 3];
    const result = await page.evaluate(
      async ({ i, phase }) => {
        const { addPiece, getCabinetSnapshot, pageDigest, pieceBlob, recognizePage } = window.test;
        const canvas = document.createElement("canvas");
        canvas.width = 920;
        canvas.height = 1260;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fffef9";
        ctx.fillRect(0, 0, 920, 1260);
        ctx.fillStyle = "hsl(" + i * 37 + " 38% 47%)";
        ctx.fillRect(40, 200, 840, 860);
        ctx.fillStyle = "#ffd675";
        ctx.beginPath();
        ctx.arc(180 + ((i * 139) % 550), 430, 108, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#182835";
        ctx.beginPath();
        ctx.moveTo(40, 970);
        ctx.lineTo(380, 590);
        ctx.lineTo(880, 910);
        ctx.lineTo(880, 1060);
        ctx.lineTo(40, 1060);
        ctx.fill();
        ctx.font = "bold 74px sans-serif";
        const phrase = ["MOON VALLEY", "NIGHT FALLS", "RED RIVER", "DARK FOREST"][i % 4];
        ctx.fillText(phrase, 80, i % 2 ? 1190 : 130);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve));
        const original = await addPiece({
          blob,
          width: canvas.width,
          height: canvas.height,
          mime: blob.type,
          sourceDigest: await pageDigest(blob),
          title: "Illustration " + i,
          artist: "",
          tags: [],
          notes: "",
          sourcePage: "",
          imageUrl: "",
          host: "",
          shelfId: "unsorted",
          // Order is dense within one shelf. The peer-title fixture uses another.
          order: getCabinetSnapshot().pieces.filter(row => row.shelfId === "unsorted").length,
        });
        const current = () => getCabinetSnapshot().pieces.find((row) => row.id === original.id);
        // A genuine repair creates a new revision with a retained original.
        ctx.fillRect(10, 10, 3, 3);
        const revised = await new Promise((resolve) => canvas.toBlob(resolve));
        await window.test.replaceDamagedImage(
          original,
          original.sourceDigest,
          new File([revised], "repair.png", { type: revised.type }),
        );
        const piece = current();
        const stop = new AbortController();
        const put = IDBObjectStore.prototype.put;
        let language, outcome;
        try {
          if (phase === "write") {
            IDBObjectStore.prototype.put = function (...args) {
              const request = put.apply(this, args);
              if (this.name === "pieces" && args[0].id === piece.id && args[0].pageText)
                stop.abort();
              return request;
            };
          }
          await recognizePage(piece, stop.signal, (event) => {
            if (event.startsWith("Loading local")) {
              language = event;
              if (phase === "model") stop.abort();
            }
            if (phase === "recognition" && event.startsWith("Recognizing text")) stop.abort();
          });
        } catch (error) {
          outcome = error.name;
        } finally {
          IDBObjectStore.prototype.put = put;
        }
        const cancelled = current();
        const live = window.workerCounts.live;
        const start = performance.now();
        await recognizePage(cancelled, new AbortController().signal, () => {});
        return {
          outcome,
          language,
          live,
          piece,
          cancelled,
          phrase,
          saved: current(),
          originalDigest: original.sourceDigest,
          ms: Math.round(performance.now() - start),
          workers: window.workerCounts,
          digest: await pageDigest(pieceBlob(piece.id)),
        };
      },
      { i, phase },
    );
    starts += phase === "model" ? 1 : 2;
    assert.equal(result.language, "Loading local English model");
    assert.equal(result.outcome, "AbortError", phase);
    assert.equal(result.live, 0);
    assert.deepEqual(result.workers, { started: starts, peak: 1, live: 0 });
    assert.ok(result.piece.imageRevision);
    assert.deepEqual(result.cancelled, result.piece);
    const { pageText, ...metadata } = result.saved;
    assert.deepEqual(metadata, result.piece);
    assert.equal(pageText.source, "ocr");
    assert.equal(result.digest, result.piece.sourceDigest);
    results.push(result);
  }
  const restored = await load(true);
  assert.equal(restored.length, baseline.length + count);
  const byId = new Map(restored.map((row) => [row.id, row]));
  for (const row of baseline) assert.deepEqual(byId.get(row.id), row);
  for (const { saved, phrase } of results) {
    const row = byId.get(saved.id);
    assert.deepEqual(row, saved);
    const index = indexPageText(row);
    assert.ok(index, "Repaired image has no searchable layer");
    const hit = pageMatcher(phrase)(index);
    assert.equal(hit?.count, 1, JSON.stringify({ phrase, text: row.pageText.boxes }));
    assert.equal(hit.boxes.length, 2);
    assert.equal(
      await page.evaluate((id) => window.test.pageDigest(window.test.pieceBlob(id)), row.id),
      row.sourceDigest,
    );
  }
  // Undo the repair after reload. The layer belongs to the newer pixels.
  // It must disappear from search even if the two pictures look identical.
  await page.evaluate(
    async (ids) => {
      const { getCabinetSnapshot, undoImageReplacement } = window.test;
      for (const id of ids)
        await undoImageReplacement(getCabinetSnapshot().pieces.find((row) => row.id === id));
    },
    results.map(({ saved }) => saved.id),
  );
  const undone = new Map((await load(true)).map((row) => [row.id, row]));
  for (const { saved, originalDigest } of results) {
    const row = undone.get(saved.id);
    assert.equal(row.sourceDigest, originalDigest);
    assert.equal(row.imageRevision, undefined);
    assert.equal(indexPageText(row), null);
    assert.equal(
      await page.evaluate((id) => window.test.pageDigest(window.test.pieceBlob(id)), row.id),
      originalDigest,
    );
  }
  const times = results.map((row) => row.ms).sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      interrupted: count,
      searchableAfterReload: count,
      originalsRestored: count,
      workers: results.at(-1).workers,
      medianRetryMs: times[Math.floor(count / 2)],
      p95RetryMs: times[Math.ceil(count * 0.95) - 1],
    }),
  );
}
