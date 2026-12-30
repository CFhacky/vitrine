// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/restore-browser.mjs --profile=96
// Add --illustrated for 3–2048 skyline pages and pixel checks after restart.
// Only this disposable Chromium instance reports process memory on Linux.
// Sampling PSS apportions shared pages and excludes the fixture generator.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { encodeBackup } from "../src/lib/backup.ts";
import { fixturePng, illustratedPng } from "./fixture-png.mjs";

async function prepare(root, count, delta, illustrated) {
  const plate = (order, seed) => {
    const bytes = illustrated ? illustratedPng(seed) : fixturePng(seed);
    return {
      id: "plate-" + order,
      order,
      savedAt: order,
      title: "Page " + order,
      artist: "",
      notes: "",
      shelfId: "unsorted",
      tags: [],
      imageUrl: "",
      host: "",
      sourcePage: "",
      width: 1024,
      height: 1024,
      mime: "image/png",
      bytes: bytes.length,
      sourceDigest: createHash("sha256").update(bytes).digest("hex"),
      blob: new Blob([bytes], { type: "image/png" }),
    };
  };
  const pages = Array.from({ length: count }, (_, i) => plate(i, i));
  assert.equal(new Set(pages.map((p) => p.sourceDigest)).size, count);
  const copy = {
    pages,
    shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
    journal: { jobs: [], quarantine: [] },
    preferences: { "vitrine-theme": "archive" },
  };
  const full = await encodeBackup(copy);
  const files = [join(root, "original.vitrine")];
  await writeFile(files[0], full.stream());
  const sizes = [full.size];
  if (delta) {
    pages[0] = plate(0, count);
    if (illustrated) pages[count - 1] = plate(count - 1, count + 1);
    copy.preferences["vitrine-theme"] = "midnight";
    const update = await encodeBackup(copy, full);
    files.push(join(root, "update.vitrine"));
    await writeFile(files[1], update.stream());
    sizes.push(update.size);
    assert.ok(update.size < full.size);
  }
  return {
    files,
    sizes,
    hashes: pages.map((p) => p.sourceDigest),
    theme: copy.preferences["vitrine-theme"],
  };
}

async function sample(cdp) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const values = await Promise.all(
    processInfo.map(async ({ id }) => {
      try {
        const report = await readFile("/proc/" + id + "/smaps_rollup", "utf8");
        return Number(report.match(/^Pss:\s+(\d+) kB/m)[1]);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ESRCH") return null;
        throw error;
      }
    }),
  );
  if (values.includes(null)) return null;
  return values.reduce((total, n) => total + n, 0);
}

async function measure(cdp, operation) {
  const values = [];
  const start = performance.now();
  let running = true;
  async function monitor() {
    if (!cdp) return;
    while (running) {
      values.push(await sample(cdp));
      await sleep(50);
    }
  }
  const work = operation().finally(() => {
    running = false;
  });
  const [elapsedMs] = await Promise.all([
    work.then(() => Math.round(performance.now() - start)),
    monitor(),
  ]);
  if (cdp) values.push(await sample(cdp));
  const complete = values.filter((n) => n !== null);
  return {
    elapsedMs,
    samples: complete.length,
    skipped: values.length - complete.length,
    peakPssKiB: complete.length ? Math.max(...complete) : null,
  };
}

export async function profileRestore(page, root, count, mode, reopen, illustrated = false) {
  const { files, sizes, hashes, theme } = await prepare(root, count, mode === "delta", illustrated);
  const context = page.context();
  const browser = context.browser();
  const cdp =
    process.platform === "linux" && browser?.browserType().name() === "chromium"
      ? await browser.newBrowserCDPSession()
      : null;
  await page.evaluate(async () => {
    await window.vitrine.bootCabinet();
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    document.body.append(input);
  });
  await page.locator("input").setInputFiles(files);
  const baselinePssKiB = cdp ? await sample(cdp) : null;
  const verify = await measure(cdp, () =>
    page.evaluate(async () => {
      const [full, update] = document.querySelector("input").files;
      const api = window.vitrine;
      window.copy = await api.decodeBackup(full);
      if (update) {
        window.copy = null;
        window.copy = await api.decodeBackup(update, full);
      }
      api.validateBackupPreferences(window.copy.preferences);
    }),
  );
  // Remove inputs before commit to detect persistence of file-backed slices.
  for (const file of files) await rm(file);
  const restore = await measure(cdp, () =>
    page.evaluate(async () => {
      await window.vitrine.restoreCabinetCopy(window.copy, ["vitrine-theme"]);
    }),
  );
  await context.close();
  const check = await reopen();
  const result = await check.evaluate(
    async ({ illustrated, delta }) => {
      const start = performance.now();
      const state = await window.vitrine.recoverInterruptedRestore();
      await window.vitrine.bootCabinet();
      const bootMs = Math.round(performance.now() - start);
      const snapshot = window.vitrine.getCabinetSnapshot();
      if (snapshot.error || !snapshot.ready) throw Error("Failed to open restored cabinet");
      const { pages, issues } = await window.vitrine.readRawCabinet();
      if (snapshot.pieces.length !== pages.length) throw Error("Cabinet page count differs on restart");
      const hashes = [];
      const canvas = document.createElement("canvas");
      canvas.width = 1024;
      canvas.height = 1;
      const ctx = illustrated ? canvas.getContext("2d", { willReadFrequently: true }) : null;
      for (const page of pages.sort((a, b) => a.order - b.order)) {
        const digest = await crypto.subtle.digest("SHA-256", await page.blob.arrayBuffer());
        const hash = Array.from(new Uint8Array(digest), (n) =>
          n.toString(16).padStart(2, "0"),
        ).join("");
        if (
          page.sourceDigest !== hash ||
          page.id !== "plate-" + hashes.length ||
          page.order !== hashes.length
        )
          throw Error("Restored image identity mismatch");
        if (illustrated) {
          const image = await createImageBitmap(page.blob);
          try {
            if (image.width !== 1024 || image.height !== 1024)
              throw Error("Wrong plate dimensions");
            ctx.drawImage(image, 0, -984);
            const pixels = ctx.getImageData(0, 0, 1024, 1).data;
            let ordinal = 0;
            for (let bit = 0; bit < 12; bit++) {
              const i = (72 + bit * 80) * 4;
              if (pixels[i + 3] !== 255) throw Error("Missing ordinal pixel");
              if (pixels[i] < 128) ordinal |= 1 << bit;
            }
            const expected =
              delta && page.order === 0
                ? pages.length
                : delta && page.order === pages.length - 1
                  ? pages.length + 1
                  : page.order;
            if (ordinal !== expected) throw Error("Wrong decoded ordinal at page " + page.order);
          } finally {
            image.close();
          }
        }
        hashes.push(hash);
      }
      return { bootMs, state, hashes, issues: issues.length, theme: localStorage.getItem("vitrine-theme") };
    },
    { illustrated, delta: mode === "delta" },
  );
  const { bootMs, ...restored } = result;
  assert.deepEqual(restored, { state: "none", hashes, issues: 0, theme });
  console.log(
    "PASS",
    JSON.stringify({
      mode,
      count,
      decoded: illustrated ? result.hashes.length : 0,
      sizes,
      bootMs,
      baselinePssKiB,
      verify,
      restore,
      checked: result.hashes.length,
    }),
  );
}
