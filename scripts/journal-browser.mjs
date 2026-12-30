// Run with node scripts/journal-browser.mjs. Set VITRINE_BROWSER to
// chromium, webkit or firefox to use a Playwright browser.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import ts from "typescript";

const source = await readFile(
  new URL("../src/lib/import-journal.ts", import.meta.url),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  },
});
const origin = "https://vitrine.test";
const browser = await launchFixtureBrowser();

try {
  const context = await browser.newContext();
  const errors = [];
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url === origin + "/journal.js")
      return route.fulfill({
        body: outputText,
        contentType: "text/javascript",
      });
    if (url === origin + "/")
      return route.fulfill({
        body: "<!doctype html>",
        contentType: "text/html",
      });
    return route.abort();
  });
  const [a, b] = await Promise.all([context.newPage(), context.newPage()]);
  for (const tab of [a, b]) {
    tab.on("pageerror", (error) => errors.push(error.message));
    await tab.goto(origin);
    await tab.evaluate(async () => {
      window.journal = await import("/journal.js");
      window.held = (id, bytes) => ({ id, input: { blob: new Blob([bytes]) } });
    });
  }

  const empty = { jobs: [], quarantine: [] };
  const snapshot = (tab) =>
    tab.evaluate(async () => {
      const data = await window.journal.readImportArchive();
      for (const page of data.quarantine)
        page.input.blob = await page.input.blob.text();
      return data;
    });
  const clear = () =>
    b.evaluate((data) => window.journal.replaceImportArchive(data), empty);

  // The same chapter and URL produce the same hold ID, even if a newer
  // review has a different image. A stale tab may already have committed
  // its own cabinet copy when the other tab saves the new hold.
  await a.evaluate(async () => {
    window.version = await window.journal.holdPage(window.held("same", "old"));
  });
  await b.evaluate(() => window.journal.holdPage(window.held("same", "new")));
  await assert.rejects(
    a.evaluate(() => window.journal.releasePage("same", window.version)),
    /held page changed/i,
  );
  assert.deepEqual((await snapshot(b)).quarantine, [{ id: "same", input: { blob: "new" } }]);
  await clear();

  // Replacement and backup restore must never reuse a previous generation,
  // even if a stale marker appears in the incoming object.
  for (const action of ["replaceImportArchive", "restoreEmptyJournal"]) {
    await b.evaluate(async (method) => {
      const held = { ...window.held("same", "next"), _heldRevision: "stale" };
      await window.journal[method]({ jobs: [], quarantine: [held] });
    }, action);
    await assert.rejects(
      a.evaluate(() => window.journal.confirmHeldPage("same", "stale")),
      /held page changed/i,
    );
    await a.evaluate(async () => {
      const view = await window.journal.readJournalSnapshot();
      const revision = view.revisions.get("same");
      if (!revision) throw Error("Missing revision");
      await window.journal.confirmHeldPage("same", revision);
      await window.journal.releasePage("same", revision);
    });
    assert.deepEqual(await snapshot(b), empty);
  }

  // Legacy records have no token. A newer write must protect the replacement
  // while an unchanged legacy row remains restorable without rewriting it.
  await a.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("vitrine-imports");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction("quarantine", "readwrite");
    for (const id of ["legacy", "edited"]) tx.objectStore("quarantine").add(window.held(id, "old"));
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    await window.journal.releasePage("legacy", undefined);
  });
  await b.evaluate(() => window.journal.holdPage(window.held("edited", "new")));
  await assert.rejects(
    a.evaluate(() => window.journal.releasePage("edited", undefined)),
    /held page changed/i,
  );
  assert.deepEqual((await snapshot(b)).quarantine, [{ id: "edited", input: { blob: "new" } }]);
  await clear();
  console.log("PASS stale releases preserved new bytes across tabs, replacements, restores and legacy holds.");

  // Simulate a panel that checked both stores before another tab wrote to one.
  for (const record of [
    { jobs: [{ url: "job" }], quarantine: [] },
    { jobs: [], quarantine: [{ id: "held" }] },
  ]) {
    assert.deepEqual(await snapshot(a), empty);
    await b.evaluate(
      (data) => window.journal.replaceImportArchive(data),
      record,
    );
    await assert.rejects(
      a.evaluate(() =>
        window.journal.restoreEmptyJournal({
          jobs: [{ url: "new" }],
          quarantine: [],
        }),
      ),
      /journal changed/i,
    );
    assert.deepEqual(
      await a.evaluate(() => window.journal.readImportArchive()),
      record,
    );
    await clear();
  }
  console.log(
    "PASS stale preflight refused a nonempty jobs or quarantine store without modifying either.",
  );

  // Two restores racing into one empty journal must produce one complete winner.
  const attempts = await Promise.all(
    [a, b].map((tab, i) =>
      tab.evaluate(async (name) => {
        try {
          await window.journal.restoreEmptyJournal({
            jobs: [{ url: name }],
            quarantine: [window.held(name, name)],
          });
          return name;
        } catch (error) {
          if (!/journal changed/i.test(error.message)) throw error;
          return null;
        }
      }, String(i)),
    ),
  );
  const winners = attempts.filter((name) => name !== null);
  assert.equal(winners.length, 1);
  const [winner] = winners;
  assert.deepEqual(await snapshot(a), {
    jobs: [{ url: winner }],
    quarantine: [{ id: winner, input: { blob: winner } }],
  });
  await clear();
  console.log(
    "PASS exactly one competing restore committed, with no internal markers exposed.",
  );

  // Simulate failure of the separate cabinet write after journal insertion.
  await a.evaluate(async () => {
    window.undo = await window.journal.restoreEmptyJournal({
      jobs: [{ url: "one" }, { url: "two" }],
      quarantine: [window.held("q1", "original"), window.held("q2", "remove")],
    });
  });
  await b.evaluate(async () => {
    const { jobs, quarantine } = await window.journal.readImportArchive();
    await window.journal.saveJobs([
      { ...jobs[0], label: "edited" },
      { url: "three" },
    ]);
    await window.journal.holdPage({ ...quarantine[0], reason: "edited" });
    await window.journal.holdPage(window.held("q3", "new"));
  });
  await a.evaluate(() => window.undo());
  assert.deepEqual(await snapshot(b), {
    jobs: [{ url: "one", label: "edited" }, { url: "three" }],
    quarantine: [
      { id: "q1", reason: "edited", input: { blob: "original" } },
      { id: "q3", input: { blob: "new" } },
    ],
  });
  await clear();
  console.log(
    "PASS rollback retained concurrent edits, new rows and held image bytes.",
  );

  await assert.rejects(
    a.evaluate(() =>
      window.journal.restoreEmptyJournal({
        jobs: [{ url: "duplicate" }, { url: "duplicate" }],
        quarantine: [window.held("q1", "data")],
      }),
    ),
    /ConstraintError|constraint|already exists/i,
  );
  assert.deepEqual(await snapshot(b), empty);
  console.log("PASS duplicate-key abort left both stores empty.");

  await a.evaluate(() => window.journal.replaceImportArchive({
    jobs: [{ url: "saved" }],
    quarantine: [window.held("saved", "original")],
  }));
  const before = await snapshot(b);
  for (const duplicate of [true, false]) {
    await assert.rejects(b.evaluate((duplicate) =>
      window.journal.replaceImportArchive({
        jobs: [{ url: "incoming" }],
        quarantine: [
          window.held("saved", "new"),
          duplicate ? window.held("saved", "duplicate") : window.held(undefined, "missing key"),
        ],
      }), duplicate));
    assert.deepEqual(await snapshot(a), before);
  }
  await clear();
  assert.deepEqual(await snapshot(a), empty);
  assert.deepEqual(errors, []);
  console.log("PASS duplicate and missing hold keys rolled back deletes, images and jobs.");
} finally {
  await browser.close();
}
