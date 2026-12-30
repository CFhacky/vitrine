// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/restore-memory.mjs [32|64|128] [--restart]
// Separate browsers for full and incremental. No archive bytes cross CDP.
// PSS is sampled across the fresh browser and its children, not the generator.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, statfs, writeFile } from "node:fs/promises";
import { freemem, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import { encodeBackup } from "../src/lib/backup.ts";
import { makePage } from "./synthetic-bmp.mjs";
import { heap, measure } from "./publish-memory.mjs";

const args = process.argv.slice(2);
const restart = args.includes("--restart");
const sizes = args.filter((arg) => arg !== "--restart");
assert.ok(sizes.length <= 1);
const size = Number(sizes[0] ?? 32);
assert.ok([32, 64, 128].includes(size));
const mib = 1024 ** 2;
const disk = await statfs(tmpdir());
assert.ok(disk.bavail * disk.bsize > (size * 4 + 256) * mib, "Insufficient temporary space");
assert.ok(freemem() > (size * 6 + 400) * mib, "Insufficient free memory");
const entry = fileURLToPath(new URL("restore-fixture.ts", import.meta.url));
const [{ output }] = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  build: {
    write: false,
    lib: { entry, name: "vitrine", formats: ["iife"] },
    rollupOptions: { output: { exports: "named" } },
  },
});
const code = output.find((item) => item.type === "chunk").code;
const root = await mkdtemp(join(tmpdir(), "vitrine-restore-study-"));
const full = join(root, "base.vitrine");
const delta = join(root, "edits.vitrine");
const expected = [];
async function generate() {
  const pages = Array.from({ length: size / 4 }, (_, order) => {
    const data = makePage(order + 1);
    const mime = "image/bmp";
    expected.push(createHash("sha256").update(data).digest("hex"));
    return {
      id: "page" + order,
      title: "Page " + order,
      shelfId: "unsorted",
      tags: [],
      artist: "",
      notes: "",
      sourcePage: "",
      imageUrl: "",
      host: "",
      width: 1024,
      height: 1023,
      mime,
      savedAt: 1,
      order,
      bytes: data.length,
      blob: new Blob([data], { type: mime }),
    };
  });
  const copy = {
    shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
    pages,
    journal: { jobs: [], quarantine: [] },
    preferences: {},
  };
  const base = await encodeBackup(copy);
  await writeFile(full, base.stream());
  for (const page of pages) page.tags.push("checked");
  const edits = await encodeBackup(copy, base);
  assert.ok(edits.size < mib);
  await writeFile(delta, edits.stream());
  console.log({ payloadMiB: size, baseBytes: base.size, deltaBytes: edits.size });
}

async function browserPid(cdp) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const pid = processInfo.find((row) => row.type === "browser")?.id;
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  return pid;
}

async function trial(incremental) {
  const origin = "https://vitrine.test/";
  const profile = join(root, incremental ? "delta-profile" : "full-profile");
  const errors = [];
  let instance;
  async function launch() {
    const options = { channel: process.env.VITRINE_BROWSER || "chrome" };
    instance = restart
      ? await chromium.launchPersistentContext(profile, options)
      : await chromium.launch(options);
    const tab = (restart && instance.pages()[0]) || (await instance.newPage());
    tab.on("pageerror", (error) => errors.push(error.name));
    await tab.route("**/*", (route) =>
      route.request().url() === origin
        ? route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><input type="file" multiple>',
          })
        : route.abort(),
    );
    return tab;
  }
  try {
    let tab = await launch();
    async function open() {
      await tab.goto(origin);
      await tab.addScriptTag({ content: code });
      await tab.evaluate(() => window.vitrine.bootCabinet().then(() => true));
    }
    await open();
    await tab.locator("input").setInputFiles(incremental ? [delta, full] : [full]);
    const cdp = await tab.context().browser().newBrowserCDPSession();
    const pid = restart ? await browserPid(cdp) : undefined;
    const renderer = await tab.context().newCDPSession(tab);
    const sample = async () => ({ ...(await heap(renderer)), ...(await measure(cdp)) });
    const before = await sample();
    const samples = [before];
    let done = false;
    const sampling = (async () => {
      while (!done) {
        await new Promise((resolve) => setTimeout(resolve, 75));
        samples.push(await sample());
      }
    })();
    let times;
    try {
      const decodeMs = await tab.evaluate(async () => {
        const [archive, base] = document.querySelector("input").files;
        const start = performance.now();
        window.decoded = await window.vitrine.decodeBackup(archive, base);
        return Math.round(performance.now() - start);
      });
      // Simulate losing access to the selected files before the first
      // database write. Verify that the original File objects fail a read.
      for (const file of incremental ? [delta, full] : [full]) await rename(file, file + ".away");
      const restoreMs = await tab.evaluate(async () => {
        const input = document.querySelector("input");
        for (const file of input.files) {
          const accessible = await file
            .slice(0, 1)
            .arrayBuffer()
            .then(
              () => true,
              () => false,
            );
          if (accessible) throw Error("Archive still available");
        }
        input.value = "";
        const start = performance.now();
        await window.vitrine.restoreCabinetCopy(window.decoded, []);
        delete window.decoded;
        return Math.round(performance.now() - start);
      });
      times = { decodeMs, restoreMs };
    } finally {
      done = true;
      await sampling;
    }
    const peak = {};
    for (const record of samples)
      for (const [k, v] of Object.entries(record)) peak[k] = Math.max(peak[k] ?? 0, v);
    // End sampling before verification. Optional clean shutdown and restart
    // reuse only this trial's disposable profile, with the inputs still absent.
    if (restart) {
      await instance.close();
      instance = undefined;
      tab = await launch();
      const fresh = await tab.context().browser().newBrowserCDPSession();
      assert.notEqual(await browserPid(fresh), pid, "Expected a new browser process");
      await fresh.detach();
    }
    await open();
    assert.equal(await tab.locator("input").evaluate((el) => el.files.length), 0);
    const report = await tab.evaluate(async () => {
      const { pages, issues } = await window.vitrine.readRawCabinet();
      if (issues.length) throw Error("Cabinet audit failed");
      const result = [];
      for (const page of pages.sort((a, b) => a.order - b.order)) {
        const image = await createImageBitmap(page.blob);
        if (image.width !== 1024 || image.height !== 1023) throw Error("Unexpected dimensions");
        image.close();
        const hash = await crypto.subtle.digest("SHA-256", await page.blob.arrayBuffer());
        result.push([
          page.id,
          page.tags,
          Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, "0")).join(""),
        ]);
      }
      return result;
    });
    assert.deepEqual(
      report,
      expected.map((sha, index) => ["page" + index, incremental ? ["checked"] : [], sha]),
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        mode: incremental ? "delta" : "full",
        reopen: restart ? "process" : "document",
        verified: report.length,
        ...times,
        before,
        peak,
        samples: samples.length,
        pssSamples: samples.filter((x) => x.processPssMiB !== undefined).length,
      }),
    );
  } finally {
    await instance?.close();
  }
}
try {
  await generate();
  await trial(false);
  await rename(full + ".away", full);
  await trial(true);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
