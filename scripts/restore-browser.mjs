// Stop a restore at IndexedDB event boundaries, then recover in a fresh tab
// or a new Chromium process with the same disposable profile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import { restoreLegacy } from "./legacy-backup.mjs";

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
const origin = "https://vitrine.test/";
const root = await mkdtemp(join(tmpdir(), "vitrine-restore-"));
const originalCovers = JSON.stringify({ unsorted: "x".repeat(128 * 1024) });
let context;
try {
  const boundaries = ["journal", "preferences", "cabinet"];
  const cases = ["tab", "process"].flatMap((mode) =>
    boundaries.map((boundary) => ({ mode, boundary })),
  );
  cases.push({ mode: "legacy", boundary: "archive" });
  for (const { mode, boundary } of cases) {
    const errors = [];
    async function launch() {
      context = await chromium.launchPersistentContext(
        join(root, mode + "-" + boundary),
        {
          channel: process.env.VITRINE_BROWSER || "chrome",
        },
      );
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
    if (mode === "legacy") {
      await restoreLegacy(open);
      assert.deepEqual(errors, []);
      await context.close();
      continue;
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
    if (mode === "process") {
      await context.close();
      await launch();
      other = await open();
    } else {
      await owner.close();
    }
    if (boundary === "preferences" && mode === "process") {
      // Exhaust the real origin-local quota, bounded to 16 MiB of temporary
      // data. Reinstating the original cover entry needs more than one chunk.
      const quota = await other.evaluate(() => {
        const block = "a".repeat(64 * 1024);
        for (let n = 0; n < 256; n++) {
          try {
            localStorage.setItem("filler-" + n, block);
          } catch (error) {
            if (error.name !== "QuotaExceededError") throw error;
            return n;
          }
        }
        throw Error("Origin quota was larger than the test budget");
      });
      assert.ok(quota > 0);
      await assert.rejects(
        other.evaluate(() => window.vitrine.recoverInterruptedRestore()),
        /quota/i,
      );
      await other.evaluate((count) => {
        for (let n = 0; n < count; n++) localStorage.removeItem("filler-" + n);
      }, quota);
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
        /Quota fixture/,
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
        pages: raw.pages.map((p) => p.id),
        shelves: raw.shelves.map((s) => s.name).sort(),
        leaked: JSON.stringify([raw, journal]).includes("_restoreId"),
      };
    }, originalCovers);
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
      pages: committed ? ["test"] : [],
      shelves: ["Concurrent", "Unsorted"],
      leaked: false,
    });
    assert.deepEqual(errors, []);
    console.log(
      "PASS",
      mode,
      "closed after",
      boundary,
      "→",
      outcome,
      "with second-tab edits preserved.",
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
