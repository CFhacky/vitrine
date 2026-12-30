// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/restore-browser.mjs --profile=96
// Only this disposable Chromium instance reports process memory on Linux.
// Sampling PSS apportions shared pages and excludes the fixture generator.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { encodeBackup } from "../src/lib/backup.ts";
import { fixturePng } from "./fixture-png.mjs";

async function prepare(root, count, delta) {
  const plate = (order, seed) => {
    const bytes = fixturePng(seed);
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
        if (error.code === "ENOENT" || error.code === "ESRCH") return 0;
        throw error;
      }
    }),
  );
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
  return {
    elapsedMs,
    samples: values.length,
    peakPssKiB: values.length ? Math.max(...values) : null,
  };
}

export async function profileRestore(page, root, count, mode, reopen) {
  const { files, sizes, hashes, theme } = await prepare(root, count, mode === "delta");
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
  const result = await check.evaluate(async () => {
    const state = await window.vitrine.recoverInterruptedRestore();
    await window.vitrine.bootCabinet();
    const { pages, issues } = await window.vitrine.readRawCabinet();
    const hashes = [];
    for (const page of pages.sort((a, b) => a.order - b.order)) {
      const digest = await crypto.subtle.digest("SHA-256", await page.blob.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join(
        "",
      );
      if (
        page.sourceDigest !== hash ||
        page.id !== "plate-" + hashes.length ||
        page.order !== hashes.length
      )
        throw Error("Restored image identity mismatch");
      hashes.push(hash);
    }
    return { state, hashes, issues: issues.length, theme: localStorage.getItem("vitrine-theme") };
  });
  assert.deepEqual(result, { state: "none", hashes, issues: 0, theme });
  console.log(
    "PASS",
    JSON.stringify({
      mode,
      count,
      sizes,
      baselinePssKiB,
      verify,
      restore,
      checked: result.hashes.length,
    }),
  );
}
