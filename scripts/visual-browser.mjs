import assert from "node:assert/strict";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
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
const browser = await launchFixtureBrowser();
try {
  const page = await browser.newPage({ offline: true });
  for (const built of [bundle, baseline]) {
    const result = Array.isArray(built) ? built[0] : built;
    await page.addScriptTag({ content: result.output[0].code });
  }
  const count = Number(process.env.VITRINE_VISUAL_PAGES ?? 0);
  assert.ok(Number.isInteger(count) && count >= 0 && count <= 5000);
  const report = await page.evaluate(async (count) => {
    const { computeDHash, hammingDistanceHex } = window.probe;
    const { closestPage, sampleDistance, visualSample } = window.compare;
    const signal = new AbortController().signal;
    const encode = (canvas, type = "image/png") =>
      new Promise((resolve) => canvas.toBlob(resolve, type, 0.63));
    async function sample(blob, id) {
      return { id, blob, hash: await computeDHash(blob), shape: await visualSample(blob, signal) };
    }
    const crops = [0, 0.05, 0.12, 0.16];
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
      for (const crop of crops) {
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
    for (const crop of crops) {
      let hashFirst = 0,
        first = 0,
        topFive = 0,
        nearestUnrelated = 1,
        worstTrue = 0;
      for (const query of variants.filter((q) => q.crop === crop)) {
        const ranked = originals.map((o) => ({
          id: o.id,
          hash: hammingDistanceHex(query.hash, o.hash),
          dist: sampleDistance(query.shape, o.shape),
        }));
        if (ranked.slice().sort((a, b) => a.hash - b.hash)[0].id === query.id) hashFirst++;
        ranked.sort((a, b) => a.dist - b.dist);
        nearestUnrelated = Math.min(nearestUnrelated, ranked.find((o) => o.id !== query.id).dist);
        worstTrue = Math.max(worstTrue, ranked.find((o) => o.id === query.id).dist);
        if (ranked[0].id === query.id) first++;
        if (ranked.slice(0, 5).some((o) => o.id === query.id)) topFive++;
      }
      scores.push({ crop, hashFirst, first, topFive, nearestUnrelated, worstTrue });
    }
    const blank = await encode(document.createElement("canvas"));
    const start = performance.now();
    const progress = [];
    const list = await closestPage(
      variants[0].blob,
      [{ id: "bad", blob: new Blob(["x"]) }, { id: "blank", blob: blank }, ...originals],
      signal,
      undefined,
      (checked, skipped) => progress.push([checked, skipped]),
    );
    const ms = Math.round(performance.now() - start);
    // A better late candidate must displace the last tied page. Earlier
    // equal scores keep their chapter order even when we only retain five.
    const ties = await closestPage(
      originals[0].blob,
      [
        ...Array.from({ length: 7 }, (_, id) => ({ id, blob: originals[1].blob })),
        { id: 7, blob: variants[crops.length - 1].blob },
      ],
      signal,
    );
    // Hold the first real candidate bitmap after decoding. Cancelling and
    // immediately retrying may not race it or cache that cancelled sample.
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const originalDecode = window.createImageBitmap;
    const pendingIndex = window.compare.createVisualIndex();
    let reads = 0,
      late,
      retry;
    window.createImageBitmap = async (...args) => {
      if (++reads !== 2) return originalDecode(...args);
      late = await originalDecode(...args);
      entered.resolve();
      await release.promise;
      return late;
    };
    try {
      const lookup = (signal) =>
        closestPage(originals[0].blob, [originals[0]], signal, pendingIndex);
      let cancelled = 0;
      const cancelLookup = async (stop) => {
        try {
          await lookup(stop.signal);
        } catch (error) {
          if (error.name !== "AbortError") throw error;
          cancelled++;
        }
      };
      const first = new AbortController();
      const pending = cancelLookup(first);
      await Promise.race([entered.promise, pending]);
      first.abort();
      const second = new AbortController();
      const queued = cancelLookup(second);
      second.abort();
      const current = lookup(signal);
      // Observe settled promises at the next task, without a timing cutoff.
      await new Promise((resolve) => setTimeout(resolve, 0));
      retry = { cancelled, beforeRelease: reads };
      release.resolve();
      await Promise.all([pending, queued]);
      retry.best = (await current)[0]?.id;
      retry.closed = late.width === 0;
      retry.reads = reads;
    } finally {
      release.resolve();
      window.createImageBitmap = originalDecode;
    }
    const cancel = new AbortController();
    const task = closestPage(originals[0].blob, originals, cancel.signal);
    cancel.abort();
    const aborted = await task.then(
      () => false,
      (error) => error.name === "AbortError",
    );
    let sustained;
    if (count) {
      // Reuse synthetic sources, decode every candidate and put the best
      // hit last. Track real ImageBitmap lifetimes across abort and retry.
      const candidates = Array.from({ length: count }, (_, id) => ({
        id,
        blob: originals[id === count - 1 ? 0 : 1 + (id % (originals.length - 1))].blob,
      }));
      const create = window.createImageBitmap;
      const close = ImageBitmap.prototype.close;
      const live = new Set();
      const stop = new AbortController();
      let opened = 0,
        peak = 0;
      const interruptAt = 2 + Math.floor(count / 2);
      window.createImageBitmap = async (...args) => {
        const image = await create(...args);
        live.add(image);
        peak = Math.max(peak, live.size);
        if (++opened === interruptAt) stop.abort();
        return image;
      };
      ImageBitmap.prototype.close = function () {
        close.call(this);
        live.delete(this);
      };
      try {
        const interrupted = await closestPage(variants[0].blob, candidates, stop.signal).then(
          () => false,
          (error) => error.name === "AbortError",
        );
        const afterAbort = live.size;
        const start = performance.now();
        const retried = await closestPage(variants[0].blob, candidates, signal);
        sustained = {
          count,
          interrupted,
          afterAbort,
          opened,
          peak,
          remaining: live.size,
          best: retried[0]?.id,
          ms: Math.round(performance.now() - start),
        };
      } finally {
        window.createImageBitmap = create;
        ImageBitmap.prototype.close = close;
      }
    }
    // Give each candidate a distinct immutable wrapper, as in the cabinet.
    // Measure a second comparison and an edit under the very same page ID.
    const chapter = Array.from({ length: count || 24 }, (_, id) => {
      const source = originals[id % originals.length].blob;
      return { id, blob: source.slice(0, source.size, source.type) };
    });
    const index = window.compare.createVisualIndex();
    const decode = window.createImageBitmap;
    let decoded = 0;
    window.createImageBitmap = (...args) => {
      decoded++;
      return decode(...args);
    };
    let repeated;
    try {
      const run = async (query) => {
        decoded = 0;
        const start = performance.now();
        const results = await closestPage(query, chapter, signal, index);
        return { results, decoded, ms: Math.round(performance.now() - start) };
      };
      const first = await run(originals[0].blob);
      const second = await run(originals[0].blob);
      chapter[0].blob = originals[1].blob;
      const changed = await run(originals[0].blob);
      repeated = {
        count: chapter.length,
        first: first.decoded,
        second: second.decoded,
        afterEdit: changed.decoded,
        firstMs: first.ms,
        secondMs: second.ms,
        identical: JSON.stringify(first.results) === JSON.stringify(second.results),
        refreshed: changed.results.every((hit) => hit.id !== 0 || hit.distance > 0),
      };
    } finally {
      window.createImageBitmap = decode;
    }
    // A warm index resolves entirely in microtasks. Simulate a user event
    // after the first batch, before all the cached scores are calculated.
    const warm = new AbortController();
    const cached = window.compare.createVisualIndex();
    const many = Array.from({ length: 512 }, (_, i) => originals[i % originals.length]);
    await closestPage(originals[0].blob, many, signal, cached);
    let last = 0;
    const cancelled = await closestPage(originals[0].blob, many, warm.signal, cached, (n) => {
      if (!last) setTimeout(() => warm.abort(), 0);
      last = n;
    }).then(
      () => false,
      (e) => e.name === "AbortError",
    );
    return {
      progress,
      last,
      cancelled,
      repeated,
      retry,
      scores,
      sustained,
      ties: ties.map((x) => x.id),
      ms,
      ids: list.map((x) => x.id),
      aborted,
    };
  }, count);
  console.log(JSON.stringify(report));
  assert.deepEqual(report.retry, {
    cancelled: 2,
    beforeRelease: 2,
    best: 0,
    closed: true,
    reads: 4,
  });

  assert.deepEqual(report.progress.at(-1), [34, 2]);
  assert.ok(report.cancelled && report.last > 0 && report.last < 512);
  const repeated = report.repeated;
  assert.equal(repeated.first, repeated.count + 1);
  assert.equal(repeated.second, Math.max(0, repeated.count - 512) + 1);
  assert.equal(repeated.afterEdit, repeated.second + 1);
  assert.ok(repeated.identical && repeated.refreshed);
  assert.equal(report.scores[0].first, 32);
  for (const score of report.scores) {
    assert.ok(score.first >= 30);
    assert.equal(score.topFive, 32);
    assert.ok(score.nearestUnrelated > 0);
  }
  assert.deepEqual(report.ties, [7, 0, 1, 2, 3]);
  assert.equal(report.ids.length, 5);
  assert.equal(report.ids[0], 0);
  assert.ok(report.ids.every(Number.isInteger));
  assert.ok(report.aborted);
  if (count) {
    const run = report.sustained;
    assert.ok(run.interrupted);
    assert.equal(run.afterAbort, 0);
    assert.equal(run.opened, 2 + Math.floor(count / 2) + count + 1);
    assert.equal(run.peak, 1);
    assert.equal(run.remaining, 0);
    assert.equal(run.best, count - 1);
  }
} finally {
  await browser.close();
}
