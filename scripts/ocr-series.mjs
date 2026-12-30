// Optional sustained local OCR run. Uses the actual store, recognizer and worker.
// VITRINE_OCR_PAGES=24 VITRINE_BROWSER=chromium node scripts/ocr-browser.mjs
import assert from "node:assert/strict";

export async function exerciseSeries(page, load, count) {
  assert(Number.isInteger(count) && count > 0 && count <= 500, "Choose 1–500 pages");
  const baseline = await load(true);
  await countWorkers(page);
  const batch = process.argv.includes("--chapter");
  if (batch) await page.evaluate(() => { window.chapter = window.test.chapterRecognizer(); });
  const expected = new Map();
  const times = [];
  for (let i = 0; i < count; i++) {
    const result = await page.evaluate(async (i) => {
      const { addPiece, pageDigest, recognizePage, getCabinetSnapshot } = window.test;
      const canvas = document.createElement("canvas");
      canvas.width = 920;
      canvas.height = 1260;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fffef9";
      ctx.fillRect(0, 0, 920, 1260);
      ctx.fillStyle = "hsl(" + i * 17 + " 43% 50%)";
      ctx.fillRect(50, 200, 820, 750 + (i % 50));
      ctx.font = "bold 74px sans-serif";
      ctx.fillStyle = "#182835";
      const phrase = ["MOON VALLEY", "NIGHT FALLS", "RED RIVER"][i % 3];
      ctx.fillText(phrase, 80, 130);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const piece = await addPiece({
        blob, width: canvas.width, height: canvas.height, mime: blob.type,
        sourceDigest: await pageDigest(blob), title: "Synthetic " + i, artist: "",
        tags: [], notes: "", sourcePage: "", imageUrl: "", host: "",
        shelfId: "unsorted", order: i + 1,
      });
      const start = performance.now();
      const progress = [];
      await recognizePage(piece, new AbortController().signal, message => progress.push(message), undefined, window.chapter);
      const saved = getCabinetSnapshot().pieces.find((row) => row.id === piece.id);
      return {
        id: piece.id, digest: piece.sourceDigest, phrase,
        actual: saved.pageText.boxes.map((box) => box.text).join(" "), progress,
        ms: Math.round(performance.now() - start), workers: window.workerCounts,
      };
    }, i);
    assert.equal(result.workers.live, batch && (i + 1) % 8 ? 1 : 0);
    assert.equal(result.actual, result.phrase);
    assert.equal(result.progress.includes("Loading local English model"), !batch || i % 8 === 0,
      "Chapter loading notice must match worker startup on page " + (i + 1));
    times.push(result.ms);
    expected.set(result.id, result);
  }
  const workers = await page.evaluate(() => {
    window.chapter?.close();
    return window.workerCounts;
  });
  assert.equal(workers.live, 0);
  assert.equal(workers.started, batch ? Math.ceil(count / 8) : count);
  assert.equal(workers.peak, 1);
  const restored = await load(true);
  assert.equal(restored.length, baseline.length + count);
  for (const row of baseline) assert.deepEqual(restored.find((p) => p.id === row.id), row);
  for (const [id, { digest, phrase }] of expected) {
    const saved = restored.find((p) => p.id === id);
    assert.equal(saved.pageText.digest, digest);
    assert.equal(saved.pageText.boxes.map((box) => box.text).join(" "), phrase);
    assert.equal(await page.evaluate((id) => window.test.pageDigest(window.test.pieceBlob(id)), id), digest);
  }
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ count, workers, medianMs: times[Math.floor(count / 2)],
    p95Ms: times[Math.ceil(count * 0.95) - 1], maxMs: times.at(-1) }));
}

export async function countWorkers(page) {
  await page.evaluate(() => {
    const live = new Set();
    window.workerCounts = { started: 0, peak: 0, live: 0 };
    // Count real browser workers without substituting fake OCR results.
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        live.add(this);
        const stats = window.workerCounts;
        stats.started++;
        stats.live = live.size;
        stats.peak = Math.max(stats.peak, live.size);
      }
      terminate() {
        super.terminate();
        live.delete(this);
        window.workerCounts.live = live.size;
      }
    };
  });
}
