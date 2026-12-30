// Close a real restore tab at IndexedDB event boundaries.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";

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
  plugins: [
    {
      name: "restore-fixture",
      resolveId(id) {
        if (id === entry) return id;
      },
      load(id) {
        if (id === entry)
          return `
        export * from "@/lib/restore-recovery";
        export * from "@/lib/import-journal";
        export * from "@/lib/cabinet-store";
      `;
      },
    },
  ],
  build: {
    write: false,
    lib: { entry, name: "vitrine", formats: ["iife"] },
    rollupOptions: { output: { exports: "named" } },
  },
});
const browser = await chromium.launch({
  channel: process.env.VITRINE_BROWSER || "chrome",
});
const origin = "https://vitrine.test/";
try {
  for (const boundary of ["journal", "preferences", "cabinet"]) {
    const context = await browser.newContext();
    const errors = [];
    context.on("page", (tab) =>
      tab.on("pageerror", (err) => errors.push(err.message)),
    );
    await context.route("**/*", (route) =>
      route.request().url() === origin
        ? route.fulfill({ body: "<!doctype html>", contentType: "text/html" })
        : route.abort(),
    );
    async function open() {
      const tab = await context.newPage();
      await tab.goto(origin);
      await tab.addScriptTag({
        content: output.find((item) => item.type === "chunk").code,
      });
      return tab;
    }
    const owner = await open();
    const other = await open();
    await owner.evaluate((boundary) => {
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
      localStorage.setItem("vitrine-covers", "{}");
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
    }, boundary);
    await owner.waitForFunction(() => window.paused, null, { timeout: 10000 });
    await assert.rejects(
      other.evaluate(() => window.vitrine.restoreCabinetCopy({}, [])),
      /Another tab/,
    );
    await other.evaluate(async () => {
      const { jobs, quarantine } = await window.vitrine.readImportArchive();
      await window.vitrine.saveJobs([{ ...jobs[0], label: "edited" }, { url: "c" }]);
      await window.vitrine.holdPage({ ...quarantine[0], reason: "edited" });
      localStorage.setItem("vitrine-theme", "mono");
      await window.vitrine.addShelf("Concurrent");
    });
    await owner.close();
    if (boundary === "preferences") {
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
    const state = await restarted.evaluate(async () => {
      const journal = await window.vitrine.readImportArchive();
      const raw = await window.vitrine.readRawCabinet();
      return {
        theme: localStorage.getItem("vitrine-theme"),
        covers: localStorage.getItem("vitrine-covers"),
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
    });
    assert.deepEqual(state, {
      theme: "mono",
      covers: committed ? '{"unsorted":"test"}' : "{}",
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
      "PASS tab closed after",
      boundary,
      "→",
      outcome,
      "with second-tab edits preserved.",
    );
    await context.close();
  }
} finally {
  await browser.close();
}
