// VITRINE_BROWSER=chromium node scripts/versionchange-browser.mjs
// All data lives in a disposable profile on a synthetic origin.
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const [{ output }] = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL("restore-fixture.ts", import.meta.url)),
      name: "vitrine",
      formats: ["iife"],
    },
  },
});
const script = output.find((item) => item.type === "chunk").code;
const browser = await launchFixtureBrowser();
const origin = "https://version-change.invalid/";
const errors = [];
async function restore(open, name) {
  const tab = await open();
  const peer = await open();
  const copy = {
    shelves: [
      { id: "unsorted", name: "Unsorted", createdAt: 0 },
      { id: "books", name: "Books", createdAt: 1 },
    ],
    pages: [],
    journal: { jobs: [{ url: "chapter" }], quarantine: [] },
    preferences: { "vitrine-theme": "midnight" },
  };
  await tab.evaluate(
    async ({ name, copy }) => {
      const api = window.vitrine;
      await api.bootCabinet();
      await api.readImportArchive();
      localStorage.setItem("vitrine-theme", "archive");
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        if (this.name === name && tx.mode === "readwrite") {
          IDBDatabase.prototype.transaction = transaction;
          tx.addEventListener("complete", (event) => {
            event.stopImmediatePropagation();
            window.resume = () => tx.oncomplete(event);
          });
        }
        return tx;
      };
      window.restore = () => api.restoreCabinetCopy(copy, ["vitrine-theme"]);
      window.pending = window.restore().then(
        () => "succeeded",
        (error) => error.message,
      );
    },
    { name, copy },
  );
  await tab.waitForFunction(() => !!window.resume);
  await peer.evaluate(
    (name) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open(name, name === "vitrine" ? 3 : 2);
        const timer = setTimeout(() => reject(Error("Blocked restore upgrade")), 15000);
        req.onupgradeneeded = () => req.transaction.abort();
        req.onerror = () => {
          clearTimeout(timer);
          if (req.error.name === "AbortError") resolve();
          else reject(req.error);
        };
        req.onsuccess = () => reject(Error("Unexpected upgrade"));
      }),
    name,
  );
  assert.match(
    await tab.evaluate(() => {
      window.resume();
      return window.pending;
    }),
    /reload/i,
  );
  const committed = name === "vitrine";
  const inventory = () =>
    peer.evaluate(async () => [
      (await window.vitrine.readRawCabinet()).shelves.map((row) => row.name).sort(),
      (await window.vitrine.readImportArchive()).jobs.map((row) => row.url),
      localStorage.getItem("vitrine-theme"),
    ]);
  assert.equal(
    await peer.evaluate(() => localStorage.getItem("vitrine-theme")),
    committed ? "midnight" : "archive",
  );
  const recover = () => peer.evaluate(() => window.vitrine.recoverInterruptedRestore());
  assert.equal(await recover(), committed ? "committed" : "rolled-back");
  await assert.rejects(
    tab.evaluate(() => window.restore()),
    /reload/i,
  );
  assert.equal(await recover(), "none", "stale retry left a new rollback plan");
  if (!committed) {
    assert.deepEqual(await inventory(), [["Unsorted"], [], "archive"]);
    await peer.evaluate((copy) => window.vitrine.restoreCabinetCopy(copy, ["vitrine-theme"]), copy);
  }
  assert.deepEqual(await inventory(), [["Books", "Unsorted"], ["chapter"], "midnight"]);
  console.log(
    "PASS",
    name,
    "interrupted restore recovered, stale retry rejected without new rollback plan",
  );
}

// A Playwright evaluate awaiting an IndexedDB callback has no implicit
// deadline. Bound the whole case in Node, including context startup/close,
// so a stalled renderer cannot also silence the diagnostic.
let phase;
async function run(name, operation) {
  phase = "opening context";
  const context = await browser.newContext();
  try {
    await context.route("**/*", (route) =>
      route.request().url() === origin
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
        : route.abort(),
    );
    async function open() {
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      await page.addScriptTag({ content: script });
      return page;
    }
    phase = "restoring";
    if (operation === "restore") return await restore(open, name);
    phase = "seeding stores";
    const tab = await open();
    await tab.evaluate(async () => {
      const api = window.vitrine;
      await api.bootCabinet();
      await api.addShelf("Existing");
      await api.saveJobs([
        {
          url: "existing",
          label: "Original",
          shelfId: "unsorted",
          state: "pending",
          reason: "",
          expected: [],
          missing: [],
        },
      ]);
    });
    phase = "pausing refresh";
    // Pause only delivery of a completed read. A late refresh must never
    // overwrite the reload notice or republish stale shelves.
    await tab.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const getAll = IDBObjectStore.prototype.getAll;
          IDBObjectStore.prototype.getAll = function (...args) {
            const req = getAll.apply(this, args);
            if (this.name === "pieces") {
              IDBObjectStore.prototype.getAll = getAll;
              const tx = this.transaction;
              req.addEventListener("success", () => {
                const done = tx.oncomplete;
                tx.oncomplete = (event) => {
                  window.resume = () => done.call(tx, event);
                  resolve();
                };
              });
            }
            return req;
          };
          window.pending = window.vitrine.refreshForImport();
          window.pending.catch(reject);
        }),
    );
    phase = "waiting for peer change";
    const peer = await open();
    const change = peer.evaluate(
      async ({ name, operation }) => {
        // A simulated legacy connection stays open until the test releases
        // it. Firefox can notify the blocker without firing request.onblocked
        // when the app connection closes during the same version change.
        const blocker =
          operation === "blocked"
            ? await new Promise((resolve, reject) => {
                const req = indexedDB.open(name);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
              })
            : undefined;
        await new Promise((resolve, reject) => {
          const req =
            operation === "delete" ? indexedDB.deleteDatabase(name) : indexedDB.open(name, name === "vitrine" ? 3 : 2);
          const timer = setTimeout(
            () => reject(Error("Timed out waiting for " + operation)),
            15000,
          );
          if (blocker)
            blocker.onversionchange = () => {
              window.releaseBlocker = () => {
                if (req.readyState !== "pending") throw Error("Upgrade bypassed the blocker");
                blocker.close();
              };
            };
          req.onupgradeneeded = () => {
            if (operation === "abort") req.transaction.abort();
            else req.result.createObjectStore("next");
          };
          req.onerror = () => {
            clearTimeout(timer);
            if (operation === "abort" && req.error.name === "AbortError") resolve();
            else reject(req.error);
          };
          req.onsuccess = () => {
            clearTimeout(timer);
            req.result?.close();
            if (operation === "abort") reject(Error("Expected abort"));
            else resolve();
          };
        });
      },
      { name, operation },
    );
    async function release() {
      if (operation !== "blocked") return;
      await peer.waitForFunction(() => !!window.releaseBlocker);
      await tab.waitForFunction(() => !!window.vitrine.getCabinetSnapshot().error);
      await peer.evaluate(() => window.releaseBlocker());
    }
    await Promise.all([change, release()]);
    phase = "resuming refresh";
    await tab.evaluate(async () => {
      window.resume();
      await window.pending;
      if (window.vitrine.getCabinetSnapshot().shelves.length)
        throw Error("Late refresh restored old shelves");
    });
    async function stale(page) {
      const result = await page.evaluate(async () => {
        const api = window.vitrine;
        const attempts = await Promise.allSettled([
          api.readRawCabinet(),
          api.readImportArchive(),
          api.addShelf("Unexpected"),
          api.saveJobs([{ url: "unexpected" }]),
        ]);
        return [
          api.getCabinetSnapshot().error,
          ...attempts.map((x) => (x.status === "rejected" ? x.reason.message : "succeeded")),
        ];
      });
      for (const message of result)
        assert.match(message ?? "", /reload|update/i, JSON.stringify(result));
    }
    phase = "checking stale access";
    await stale(tab);
    if (operation === "delete") {
      // Probe absence without recreating the database.
      assert.equal(
        await peer.evaluate(
          (name) =>
            new Promise((resolve, reject) => {
              const req = indexedDB.open(name);
              req.onupgradeneeded = () => req.transaction.abort();
              req.onerror = () =>
                req.error.name === "AbortError" ? resolve(true) : reject(req.error);
              req.onsuccess = () => {
                req.result.close();
                resolve(false);
              };
            }),
          name,
        ),
        true,
      );
    }
    const compatible = operation === "delete" || operation === "abort";
    if (!compatible) {
      // A fresh client seeing a newer store must leave it untouched.
      await peer.evaluate(async (name) => {
        const api = window.vitrine;
        if (name === "vitrine") await api.bootCabinet();
        else await api.readImportArchive().catch(() => {});
      }, name);
      await stale(peer);
    } else {
      const inventory = await peer.evaluate(async () => {
        const api = window.vitrine;
        await api.bootCabinet();
        return [
          (await api.readRawCabinet()).shelves.map((s) => s.name).sort(),
          (await api.readImportArchive()).jobs.map((j) => j.url),
        ];
      });
      assert.deepEqual(inventory, [
        operation === "delete" && name === "vitrine" ? ["Unsorted"] : ["Existing", "Unsorted"],
        operation === "delete" && name === "vitrine-imports" ? [] : ["existing"],
      ]);
      await stale(tab);
    }
    console.log("PASS", name, operation, "stale session refused both stores");
  } finally {
    phase = "closing context";
    await context.close();
  }
}
try {
  for (const name of ["vitrine-imports", "vitrine"]) {
    for (const op of ["restore", "delete", "upgrade", "blocked", "abort"]) {
      let timer;
      try {
        await Promise.race([
          run(name, op),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error(`${name} ${op} timed out while ${phase}`)),
              60000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
