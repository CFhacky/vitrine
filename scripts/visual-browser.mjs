import assert from "node:assert/strict";
import { chromium } from "playwright";
import { build } from "vite";
import { fileURLToPath } from "node:url";
const entry = (name) => fileURLToPath(new URL("../src/lib/" + name + ".ts", import.meta.url));
const bundle = await build({
  configFile: false,
  logLevel: "error",
  build: {
    write: false,
    lib: { entry: entry("visual-match"), formats: ["iife"], name: "compare" },
  },
});
const baseline = await build({
  configFile: false,
  logLevel: "error",
  build: {
    write: false,
    lib: { entry: entry("image-probe"), formats: ["iife"], name: "probe" },
  },
});
const browser = await chromium.launch({ channel: process.env.VITRINE_BROWSER || "chrome" });
try {
  const page = await browser.newPage({ offline: true });
  for (const built of [bundle, baseline]) {
    const result = Array.isArray(built) ? built[0] : built;
    await page.addScriptTag({ content: result.output[0].code });
  }
  const report = await page.evaluate(async () => {
    const { computeDHash, hammingDistanceHex } = window.probe;
    const { closestPage, sampleDistance, visualSample } = window.compare;
    const signal = new AbortController().signal;
    const encode = (canvas, type = "image/png") =>
      new Promise((resolve) => canvas.toBlob(resolve, type, 0.63));
    async function sample(blob, id) {
      return { id, blob, hash: await computeDHash(blob), shape: await visualSample(blob, signal) };
    }
    const originals = [],
      variants = [];
    for (let id = 0; id < 32; id++) {
      const canvas = document.createElement("canvas");
      canvas.width = 384;
      canvas.height = 576;
      const ctx = canvas.getContext("2d");
      let seed = (id + 31) * 1024;
      const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 384, 576);
      for (let row = 0; row < 3; row++) {
        ctx.save();
        ctx.translate(12, row * 188 + 10);
        ctx.beginPath();
        ctx.rect(0, 0, 360, 178);
        ctx.clip();
        ctx.fillStyle = "#ddd";
        ctx.fillRect(0, 0, 360, 178);
        for (let j = 0; j < 15; j++) {
          ctx.fillStyle =
            "hsl(" + Math.floor(random() * 360) + " 55% " + (5 + 85 * random()) + "%)";
          ctx.beginPath();
          ctx.arc(random() * 360, random() * 178, 8 + 60 * random(), 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.strokeRect(0, 0, 360, 178);
        ctx.restore();
      }
      originals.push(await sample(await encode(canvas), id));
      for (const crop of [0, 0.05, 0.12]) {
        const out = document.createElement("canvas");
        out.width = 192;
        out.height = 288;
        const dest = out.getContext("2d");
        dest.filter = "grayscale(1) contrast(0.85)";
        dest.drawImage(
          canvas,
          384 * crop,
          576 * crop,
          384 * (1 - 2 * crop),
          576 * (1 - 2 * crop),
          0,
          0,
          192,
          288,
        );
        dest.fillStyle = "white";
        dest.fillRect(10, 10, 75, 24);
        dest.fillStyle = "black";
        dest.fillText("New lettering", 14, 25);
        variants.push({ crop, ...(await sample(await encode(out, "image/jpeg"), id)) });
      }
    }
    const scores = [];
    for (const crop of [0, 0.05, 0.12]) {
      let hashFirst = 0,
        first = 0,
        topFive = 0;
      for (const query of variants.filter((q) => q.crop === crop)) {
        const ranked = originals.map((o) => ({
          id: o.id,
          hash: hammingDistanceHex(query.hash, o.hash),
          dist: sampleDistance(query.shape, o.shape),
        }));
        if (ranked.slice().sort((a, b) => a.hash - b.hash)[0].id === query.id) hashFirst++;
        ranked.sort((a, b) => a.dist - b.dist);
        if (ranked[0].id === query.id) first++;
        if (ranked.slice(0, 5).some((o) => o.id === query.id)) topFive++;
      }
      scores.push({ crop, hashFirst, first, topFive });
    }
    const blank = await encode(document.createElement("canvas"));
    const start = performance.now();
    const list = await closestPage(
      variants[0].blob,
      [{ id: "bad", blob: new Blob(["x"]) }, { id: "blank", blob: blank }, ...originals],
      signal,
    );
    const ms = Math.round(performance.now() - start);
    const cancel = new AbortController();
    const task = closestPage(originals[0].blob, originals, cancel.signal);
    cancel.abort();
    return {
      scores,
      ms,
      ids: list.map((x) => x.id),
      aborted: await task.then(
        () => false,
        (error) => error.name === "AbortError",
      ),
    };
  });
  console.log(JSON.stringify(report));
  assert.equal(report.scores[0].first, 32);
  assert.ok(report.scores[1].topFive >= 28);
  assert.equal(report.ids.length, 5);
  assert.equal(report.ids[0], 0);
  assert.ok(report.ids.every(Number.isInteger));
  assert.ok(report.aborted);
} finally {
  await browser.close();
}
