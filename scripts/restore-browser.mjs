// Stop a restore at IndexedDB event boundaries, then recover in a fresh tab
// or a new process with the same disposable profile.
// Set VITRINE_BROWSER=webkit or firefox for the non-CDP cases.
// Pass --crash to additionally terminate disposable Chromium processes via CDP.
import assert from "node:assert/strict";
import { lstat, mkdtemp, opendir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { build } from "vite";
import { restoreEditions, restoreLegacy, restorePosition, restoreSparsePage } from "./legacy-backup.mjs";
import { fillPreferenceStorage, restoreQuota } from "./restore-quota.mjs";

const entry = fileURLToPath(
  new URL("restore-fixture.ts", import.meta.url),
).replaceAll("\\", "/");
const [{ output }] = await build({
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  configFile: false,
  logLevel: "error",
  resolve: {
    alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
  },
  build: {
    write: false,
    lib: { entry, name: "vitrine", formats: ["iife"] },
    rollupOptions: { output: { exports: "named" } },
  },
});
const channel = process.env.VITRINE_BROWSER || "chrome";
const engine =
  channel === "firefox" ? firefox : channel === "webkit" ? webkit : chromium;
if (process.argv.includes("--crash") && engine !== chromium)
  throw Error("--crash requires Chromium");
// Exercise WebKit's IndexedDB rewrite behavior with a compatibility user
// agent and a suppressed vendor string, as on privacy-filtered clients.
const masked = process.argv.includes("--masked-webkit");
if (masked && engine !== webkit) throw Error("--masked-webkit requires WebKit");
const origin = "https://vitrine.test/";
// Measure only the closed synthetic profile. This includes the browser's
// own files and journals. Logical size is not free space or resident memory.
async function profileSize(path, total = { bytes: 0, blobs: 0, blobBytes: 0 }) {
  for await (const entry of await opendir(path)) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await profileSize(child, total);
    else if (entry.isFile()) {
      const size = (await lstat(child)).size;
      total.bytes += size;
      if (entry.name.endsWith(".blob")) {
        total.blobs++;
        total.blobBytes += size;
      }
    }
  }
  return total;
}
const root = await mkdtemp(join(tmpdir(), "vitrine-restore-"));
const originalCovers = JSON.stringify({ unsorted: "x".repeat(128 * 1024) });
let context;
try {
  const boundaries = ["journal", "preferences", "cabinet"];
  const modes = ["tab", "process"];
  if (process.argv.includes("--crash")) modes.push("crash");
  const cases = modes.flatMap((mode) =>
    boundaries.map((boundary) => ({ mode, boundary })),
  );

  if (engine === chromium) cases.unshift({ mode: "quota", boundary: "cabinet" });
  if (process.argv.includes("--legacy-only")) cases.length = 0;
  for (const boundary of ["archive", "editions", "sparse", "position"]) cases.push({ mode: "legacy", boundary });
  const repairs = process.argv.find((arg) => arg.startsWith("--repair-cycles="))?.split("=")[1];
  const repeat = repairs ?? process.argv.find((arg) => arg.startsWith("--cycles="))?.slice(9);
  if (repeat !== undefined) {
    assert.match(repeat, /^[1-9][0-9]?$/);
    assert.ok(Number(repeat) <= (repairs ? 48 : 24));
    cases.splice(0, cases.length, { mode: "cycles", boundary: "images" });
  }
  const profile = process.argv.find((arg) => arg.startsWith("--profile="))?.slice(10);
  const illustrated = process.argv.includes("--illustrated");
  if (illustrated && !profile) throw Error("--illustrated requires --profile=COUNT");
  if (profile !== undefined) {
    assert.ok(
      Number.isInteger(Number(profile)) &&
        Number(profile) >= (illustrated ? 3 : 2) &&
        Number(profile) <= (illustrated ? 2048 : 255),
    );
    cases.splice(0, cases.length, ...["full", "delta"].map((boundary) => ({ mode: "profile", boundary })));
  }
  if (process.argv.includes("--pdf-editions"))
    cases.splice(0, cases.length, { mode: "editions", boundary: "pdf" });
  if (process.argv.includes("--duplicate-profiles"))
    cases.splice(0, cases.length, ...["seed", "full", "delta"].map((boundary) => ({ mode: "duplicates", boundary })));
  if (process.argv.includes("--clear-storage"))
    cases.splice(0, cases.length, { mode: "clear", boundary: "files" });
  for (const { mode, boundary } of cases) {
    const errors = [];
    async function launch() {
      context = await engine.launchPersistentContext(
        join(root, mode + "-" + boundary),
        {
          userAgent: masked
            ? "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
            : undefined,
          channel: engine === chromium ? channel : undefined,
          args:
            mode === "crash"
              ? [
                  "--disable-breakpad",
                  "--disable-crashpad-for-testing",
                  "--disable-crash-reporter",
                ]
              : [],
        },
      );
      if (masked)
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "vendor", { value: "" });
        });
      context.on("page", (tab) =>
        tab.on("pageerror", (err) => errors.push(err.message)),
      );
      await context.route("**/*", (route) =>
        route.request().url() === origin
          ? route.fulfill({ body: "<!doctype html>", contentType: "text/html" })
          : route.abort(),
      );
    }
    await launch();
    async function open() {
      const tab = await context.newPage();
      await tab.goto(origin);
      await tab.addScriptTag({
        content: output.find((item) => item.type === "chunk").code,
      });
      return tab;
    }
    if (mode === "editions") {
      const { restorePdfEditions } = await import("./pdf-editions.mjs");
      await restorePdfEditions(await open(), async () => {
        await context.close();
        await launch();
        return open();
      });
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    if (mode === "duplicates") {
      const { duplicateProfiles } = await import("./duplicate-profiles.mjs");
      await duplicateProfiles(await open(), root, boundary, async () => {
        await context.close();
        await launch();
        return open();
      });
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    if (mode === "profile") {
      const { profileRestore } = await import("./restore-profile.mjs");
      await profileRestore(await open(), root, Number(profile), boundary, async () => {
        await launch();
        return open();
      }, illustrated);
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    if (mode === "clear") {
      const { exerciseClear } = await import("./clear-storage.mjs");
      const samples = [];
      for (const stage of ["seed", "clear", "reopen"]) {
        if (stage !== "seed") await launch();
        await exerciseClear(await open(), stage);
        await context.close();
        assert.deepEqual(errors, []);
        samples.push(await profileSize(join(root, mode + "-" + boundary)));
      }
      console.log("Closed profiles after seed, clear and reopen", samples);
      if (engine === webkit) {
        assert.ok(
          samples[0].blobs > 0 && samples[0].blobBytes > 0,
          "No nonempty WebKit blob files found after seeding. Cannot verify file cleanup.",
        );
        assert.equal(samples[2].blobs, 0, "WebKit retained cleared image files");
      }
      console.log("PASS cleared 513 images and 513 held pages across a cold restart.");
      continue;
    }
    if (mode === "cycles") {
      const { checkStorage } = repairs
        ? await import("./repair-cycles.mjs")
        : await import("./storage-cycles.mjs");
      for (let cycle = 0; cycle <= Number(repeat); cycle++) {
        if (cycle) await launch();
        await checkStorage(await open(), cycle, Number(repeat));
        await context.close();
        assert.deepEqual(errors, []);
        const measure = process.argv.includes("--measure-storage");
        const guard = repairs && process.argv.includes("--round-trip") && engine === webkit;
        if (measure || guard) {
          const { bytes, blobs, blobBytes } = await profileSize(join(root, mode + "-" + boundary));
          assert.ok(bytes > 0);
          if (measure) console.log(JSON.stringify({ cycle, closedProfileBytes: bytes, blobs, blobBytes }));
          if (guard && blobs) {
            console.log("WebKit retained", blobs, "blob files,", blobBytes, "bytes");
            // 24 x 512px PNGs and two revisions need under 24 MiB.
            // Allow an additional generation awaiting cleanup.
            assert.ok(blobBytes < 72 * 1024 * 1024, "Unbounded file growth after clear and restore");
          } else if (guard) console.log("WebKit blob layout unavailable, skipped file growth check");
        }
      }
      continue;
    }
    if (mode === "quota") {
      await restoreQuota(open, context, origin);
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    if (mode === "legacy") {
      if (boundary === "editions") await restoreEditions(open);
      else if (boundary === "sparse") await restoreSparsePage(open);
      else if (boundary === "position") await restorePosition(open);
      else await restoreLegacy(open, root);
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    if (mode === "crash") {
      // Start from a previous session's durable settings. A seed written
      // immediately before the crash could itself be lost.
      const seed = await open();
      await seed.evaluate((covers) => {
        localStorage.setItem("vitrine-theme", "archive");
        localStorage.setItem("vitrine-covers", covers);
      }, originalCovers);
      await context.close();
      await launch();
    }
    const owner = await open();
    let other = await open();
    await owner.evaluate(
      async ({ boundary, originalCovers }) => {
        // Stall only JS notification of a completed transaction or open.
        function pause(event) {
          event.stopImmediatePropagation();
          window.paused = true;
        }
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (...args) {
          const request = open.apply(this, args);
          if (boundary === "preferences" && args[0] === "vitrine")
            request.addEventListener("success", pause);
          return request;
        };
        const transaction = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          if (
            tx.mode === "readwrite" &&
            ((boundary === "journal" && this.name === "vitrine-imports") ||
              (boundary === "cabinet" && this.name === "vitrine"))
          )
            tx.addEventListener("complete", pause);
          return tx;
        };
        localStorage.setItem("vitrine-theme", "archive");
        localStorage.setItem("vitrine-covers", originalCovers);
        const preferences = {
          "vitrine-theme": "midnight",
          "vitrine-covers": '{"unsorted":"test"}',
        };
        const blob = new Blob(["held"]);
        void window.vitrine.restoreCabinetCopy(
          {
            shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
            pages: [
              {
                id: "test",
                title: "page",
                savedAt: 0,
                shelfId: "unsorted",
                imageUrl: "",
                sourcePage: "",
                host: "",
                artist: "",
                notes: "",
                tags: [],
                width: 1,
                height: 1,
                mime: "image/png",
                bytes: 4,
                blob,
              },
            ],
            journal: {
              jobs: [{ url: "a" }, { url: "b" }],
              quarantine: [
                { id: "a", input: { blob } },
                { id: "b", input: { blob } },
              ],
            },
            preferences,
          },
          Object.keys(preferences),
        );
      },
      { boundary, originalCovers },
    );
    await owner.waitForFunction(() => window.paused, null, { timeout: 10000 });
    await assert.rejects(
      other.evaluate(() => window.vitrine.restoreCabinetCopy({}, [])),
      /Another tab/,
    );
    if (mode !== "crash") {
      await other.evaluate(async () => {
        const { jobs, quarantine } = await window.vitrine.readImportArchive();
        await window.vitrine.saveJobs([
          { ...jobs[0], label: "edited" },
          { url: "c" },
        ]);
        await window.vitrine.holdPage({ ...quarantine[0], reason: "edited" });
        localStorage.setItem("vitrine-theme", "mono");
        await window.vitrine.addShelf("Concurrent");
      });
    }
    if (mode === "crash") {
      // CDP targets only this fresh browser and disposable profile.
      const browser = context.browser();
      const session = await browser.newBrowserCDPSession();
      const closed = context.waitForEvent("close", { timeout: 12000 });
      void session.send("Browser.crash").catch(() => {});
      await closed;
      await launch();
      other = await open();
    } else if (mode === "process") {
      await context.close();
      await launch();
      other = await open();
    } else {
      await owner.close();
    }
    if (boundary === "cabinet" && mode === "process") {
      // Also cover a lost localStorage flush in the default suite. Simulate
      // one stale key alongside a newer edit from a concurrent tab.
      await other.evaluate((covers) => {
        localStorage.setItem("vitrine-covers", covers);
      }, originalCovers);
    }
    if (boundary === "preferences" && mode === "process") {
      const freeSpace = await fillPreferenceStorage(other);
      await assert.rejects(
        other.evaluate(() => window.vitrine.recoverInterruptedRestore()),
        /quota/i,
      );
      await freeSpace();
      await context.close();
      await launch();
      other = await open();
      console.log(
        "PASS real localStorage quota interrupted rollback. Retrying after another process restart.",
      );
    }
    if (boundary === "preferences" && mode === "tab") {
      // A second failure after journal rollback must keep the checkpoint.
      const starved = await open();
      await assert.rejects(
        starved.evaluate(() => {
          Storage.prototype.setItem = () => {
            throw new DOMException("Quota fixture", "QuotaExceededError");
          };
          return window.vitrine.recoverInterruptedRestore();
        }),
        /Storage quota exceeded while restoring settings/,
      );
      await starved.close();
      console.log(
        "PASS simulated quota failure interrupted rollback. Retrying from another tab.",
      );
    }
    const restarted = await open();
    const committed = boundary === "cabinet";
    const outcome = await restarted.evaluate(() =>
      window.vitrine.recoverInterruptedRestore(),
    );
    assert.equal(outcome, committed ? "committed" : "rolled-back");
    assert.equal(
      await other.evaluate(() => window.vitrine.recoverInterruptedRestore()),
      "none",
    );
    const state = await restarted.evaluate(async (originalCovers) => {
      const journal = await window.vitrine.readImportArchive();
      const raw = await window.vitrine.readRawCabinet();
      return {
        theme: localStorage.getItem("vitrine-theme"),
        covers:
          localStorage.getItem("vitrine-covers") === originalCovers
            ? "original"
            : localStorage.getItem("vitrine-covers"),
        jobs: journal.jobs,
        held: await Promise.all(
          journal.quarantine.map(async (row) => [
            row.id,
            row.reason ?? null,
            await row.input.blob.text(),
          ]),
        ),
        pages: await Promise.all(
          raw.pages.map(async (p) => [p.id, await p.blob.text()]),
        ),
        shelves: raw.shelves.map((s) => s.name).sort(),
        leaked: JSON.stringify([raw, journal]).includes("_restoreId"),
      };
    }, originalCovers);
    if (mode === "crash") {
      const jobs = committed ? [{ url: "a" }, { url: "b" }] : [];
      assert.deepEqual(state, {
        theme: committed ? "midnight" : "archive",
        covers: committed ? '{"unsorted":"test"}' : "original",
        jobs,
        held: jobs.map((job) => [job.url, null, "held"]),
        pages: committed ? [["test", "held"]] : [],
        shelves: ["Unsorted"],
        leaked: false,
      });
    } else {
      assert.deepEqual(state, {
        theme: "mono",
        covers: committed ? '{"unsorted":"test"}' : "original",
        jobs: [
          { url: "a", label: "edited" },
          ...(committed ? [{ url: "b" }] : []),
          { url: "c" },
        ],
        held: [
          ["a", "edited", "held"],
          ...(committed ? [["b", null, "held"]] : []),
        ],
        pages: committed ? [["test", "held"]] : [],
        shelves: ["Concurrent", "Unsorted"],
        leaked: false,
      });
    }
    assert.deepEqual(errors, []);
    console.log(
      "PASS",
      mode,
      mode === "crash" ? "after" : "closed after",
      boundary,
      "→",
      outcome,
      mode === "crash"
        ? "with original or restored preferences intact."
        : "with second-tab edits preserved.",
    );
    await context.close();
  }
} finally {
  try {
    await context?.close();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
