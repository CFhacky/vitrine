// VITRINE_BROWSER=chromium node scripts/revision-upgrade.mjs
// One disposable browser context. Each trial owns a different synthetic origin.
import assert from "node:assert/strict";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const bundle = await build({
  configFile: false,
  logLevel: "error",
  build: {
    write: false,
    lib: { entry: "src/lib/import-journal.ts", formats: ["iife"], name: "library" },
  },
});
const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
const browser = await launchFixtureBrowser();
const marker = "revision-text-v2";
try {
  const context = await browser.newContext();
  await context.route("**/*", (route) =>
    route.request().url().endsWith(".invalid/")
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
      : route.abort(),
  );
  async function open(kind) {
    const tab = await context.newPage();
    await tab.goto("https://" + kind + ".invalid/");
    await tab.addScriptTag({ content: output.find((chunk) => chunk.isEntry).code });
    await tab.evaluate(
      ({ kind, marker }) => {
        const request = (req) =>
          new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
        window.seed = async (version) => {
          const req = indexedDB.open("vitrine", version);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (kind !== "missing") db.createObjectStore("shelves", { keyPath: "id" });
            const pieces = db.createObjectStore("pieces", {
              keyPath: kind === "wrong-key" ? "legacy" : "id",
              autoIncrement: kind === "generated",
            });
            pieces.add({
              id: "current",
              legacy: "earlier",
              blob: new Blob(["current pixels"]),
              imageHistory: [
                { blob: new Blob(["previous pixels"]), pageText: { text: "previous text" } },
              ],
            });
            if (kind === "extra" || kind === "experimental") db.createObjectStore("other");
            if (version === 2 && kind !== "unmarked")
              db.createObjectStore(
                marker,
                kind === "wrong-marker" ? { keyPath: "name" } : undefined,
              );
          };
          (await request(req)).close();
        };
        window.inspect = async () => {
          const db = await request(indexedDB.open("vitrine"));
          try {
            const pieces = db.transaction("pieces").objectStore("pieces");
            const rows = await request(pieces.getAll());
            const [row] = rows;
            return {
              version: db.version,
              stores: Array.from(db.objectStoreNames),
              rows: rows.length,
              key: pieces.keyPath,
              generated: pieces.autoIncrement,
              pixels: await row.blob.text(),
              previous: await row.imageHistory[0].blob.text(),
              text: row.imageHistory[0].pageText.text,
            };
          } finally {
            db.close();
          }
        };
        window.attempt = async () => {
          try {
            const db = await window.library.openLibraryDatabase("vitrine", () => {
              throw Error("Do not reinitialize");
            });
            db.close();
            return "accepted";
          } catch (error) {
            if (error instanceof window.library.UpgradeRequired) return "prompt";
            return window.library.storageSession.aborted ? "refused" : error.name;
          }
        };
        window.oldWriter = async () => {
          try {
            const db = await request(indexedDB.open("vitrine", 1));
            db.close();
            return "accepted";
          } catch (error) {
            return error.name;
          }
        };
      },
      { kind, marker },
    );
    return tab;
  }
  for (const interruption of ["abort", "blocked", "closed"]) {
    const tab = await open(interruption);
    await tab.evaluate(() => window.seed(1));
    const before = await tab.evaluate(() => window.inspect());
    assert.equal(await tab.evaluate(() => window.attempt()), "prompt");
    assert.deepEqual(await tab.evaluate(() => window.inspect()), before);
    await tab.evaluate(
      async ({ interruption, marker }) => {
        if (interruption === "blocked") {
          const req = indexedDB.open("vitrine", 1);
          await new Promise((resolve, reject) => {
            req.onsuccess = resolve;
            req.onerror = () => reject(req.error);
          });
          window.release = () => req.result.close();
        } else {
          const create = IDBDatabase.prototype.createObjectStore;
          IDBDatabase.prototype.createObjectStore = function (...args) {
            const store = create.apply(this, args);
            if (args[0] !== marker) return store;
            const tx = store.transaction;
            if (interruption === "abort") tx.abort();
            else {
              // Keep the upgrade active until Playwright actually closes the tab.
              const deadline = performance.now() + 15000;
              const next = () => {
                if (performance.now() > deadline) throw Error("Timed out closing upgrade tab");
                tx.objectStore("pieces").count().onsuccess = next;
              };
              next();
              window.upgrading = true;
            }
            return store;
          };
        }
        window.pending = window.library.upgradeCopiedCabinet().then(
          () => "accepted",
          (error) => error.name,
        );
      },
      { interruption, marker },
    );
    if (interruption === "closed") await tab.waitForFunction(() => window.upgrading);
    else {
      assert.equal(
        await tab.evaluate(() => window.pending),
        interruption === "abort" ? "AbortError" : "Error",
      );
      if (interruption === "blocked") {
        await tab.evaluate(() => window.release());
        // A queued request can resume once the blocker closes. Keep the
        // requesting tab alive and ensure its obsolete upgrade aborts.
        assert.deepEqual(await tab.evaluate(() => window.inspect()), before);
      }
    }
    await tab.close();
    const retry = await open(interruption);
    assert.deepEqual(await retry.evaluate(() => window.inspect()), before);
    assert.equal(await retry.evaluate(() => window.oldWriter()), "accepted");
    assert.equal(await retry.evaluate(() => window.attempt()), "prompt");
    await retry.evaluate(() => window.library.upgradeCopiedCabinet());
    // The upgrade cannot revive a tab with stale pre-upgrade state.
    assert.equal(await retry.evaluate(() => window.library.storageSession.aborted), true);
    assert.deepEqual(await retry.evaluate(() => window.inspect()), {
      ...before,
      version: 2,
      stores: [...before.stores, marker].sort(),
    });
    assert.equal(await retry.evaluate(() => window.oldWriter()), "VersionError");
    await retry.close();
    const fresh = await open(interruption);
    assert.equal(await fresh.evaluate(() => window.attempt()), "accepted");
    await fresh.close();
    console.log(
      "PASS",
      interruption,
      "rolled back, both blobs retained, retry upgraded and v1 refused",
    );
  }
  for (const [kind, version] of [
    ["newer", 3],
    ["unmarked", 2],
    ["experimental", 1],
    ["missing", 2],
    ["extra", 2],
    ["wrong-key", 2],
    ["wrong-marker", 2],
    ["generated", 1],
  ]) {
    const tab = await open(kind);
    await tab.evaluate((version) => window.seed(version), version);
    const before = await tab.evaluate(() => window.inspect());
    assert.equal(await tab.evaluate(() => window.attempt()), "refused", kind);
    assert.deepEqual(await tab.evaluate(() => window.inspect()), before, kind);
    await assert.rejects(
      tab.evaluate(() => window.library.upgradeCopiedCabinet()),
      /No upgrade pending/,
    );
    // A rejected cabinet must also block creation of the import journal.
    assert.equal(
      await tab.evaluate(async () => {
        try {
          await window.library.readyImportJournal();
        } catch {
          return !(await indexedDB.databases()).some((entry) => entry.name === "vitrine-imports");
        }
        return false;
      }),
      true,
      kind,
    );
    await tab.close();
  }
  const removed = await open("removed");
  await removed.evaluate(() => window.seed(1));
  assert.equal(await removed.evaluate(() => window.attempt()), "prompt");
  await removed.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase("vitrine");
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      }),
  );
  await assert.rejects(removed.evaluate(() => window.library.upgradeCopiedCabinet()));
  assert.equal(await removed.evaluate(async () => (await indexedDB.databases()).length), 0);
  await removed.close();
  // Match startup order: the cabinet prompts first. A later explicit
  // upgrade must check the journal before committing a new cabinet version.
  for (const kind of ["future-journal", "wrong-journal", "valid-journal"]) {
    const journal = await open(kind);
    await journal.evaluate(async (kind) => {
      await window.seed(1);
      const req = indexedDB.open("vitrine-imports", kind === "future-journal" ? 2 : 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("jobs", { keyPath: kind === "wrong-journal" ? "name" : "url" }).add({
          name: "Original",
          url: "saved",
        });
        db.createObjectStore("quarantine", { keyPath: "id" });
      };
      await new Promise((resolve, reject) => {
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
      });
      req.result.close();
    }, kind);
    const before = await journal.evaluate(() => window.inspect());
    assert.equal(await journal.evaluate(() => window.attempt()), "prompt");
    const result = await journal.evaluate(async () => {
      const api = window.library;
      try {
        await api.upgradeCopiedCabinet();
        return "upgraded";
      } catch (error) {
        return error instanceof api.NewerVersionRequired ? "newer" : error.message;
      }
    });
    if (kind === "valid-journal") {
      assert.equal(result, "upgraded");
      assert.equal(await journal.evaluate(() => window.oldWriter()), "VersionError");
    } else {
      assert.equal(
        result,
        kind === "future-journal"
          ? "newer"
          : "Unrecognized import journal. Keep the original and check your backup.",
      );
      assert.deepEqual(await journal.evaluate(() => window.inspect()), before);
      assert.equal(await journal.evaluate(() => window.oldWriter()), "accepted");
    }
    const retained = await journal.evaluate(async () => {
      const request = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await request(indexedDB.open("vitrine-imports"));
      try {
        return [db.version, await request(db.transaction("jobs").objectStore("jobs").getAll())];
      } finally {
        db.close();
      }
    });
    assert.deepEqual(retained, [
      kind === "future-journal" ? 2 : 1,
      [{ name: "Original", url: "saved" }],
    ]);
    await journal.close();
  }
  console.log(
    "PASS cabinet-first upgrades preserve valid jobs and leave v1 readable for incompatible journals.",
  );
  console.log(
    "PASS rejected unknown versions and incompatible schemas without an upgrade or row changes.",
  );
} finally {
  await browser.close();
}
