// Run with node scripts/journal-browser.mjs. Set VITRINE_BROWSER to
// chromium, webkit or firefox to use a Playwright browser.
import assert from "node:assert/strict";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import { outputText } from "./journal-module.mjs";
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

  if (process.env.VITRINE_BROWSER === "webkit") {
    // Fail on the first key after a complete batch, then queue a peer
    // write while the retry is still removing the old records.
    await a.evaluate(async () => {
      await window.journal.replaceImportArchive({
        jobs: [{ url: "old" }],
        quarantine: Array.from({ length: 257 }, (_, i) =>
          window.held(String(i).padStart(3, "0"), String(i))),
      });
      window.prior = (await window.journal.readJournalSnapshot()).revisions;
    });
    const before = await snapshot(b);
    assert.equal(before.quarantine.length, 257);
    await a.exposeFunction("writeFromPeer", () =>
      b.evaluate(() => window.journal.holdPage(window.held("peer", "peer bytes"))),
    );
    const replace = (fail) =>
      a.evaluate(async (fail) => {
        const original = IDBObjectStore.prototype.delete;
        let deletes = 0;
        let peerWrite;
        IDBObjectStore.prototype.delete = function (key) {
          if (this.name === "quarantine") {
            deletes++;
            if (!fail && deletes === 1) peerWrite = window.writeFromPeer();
            if (fail && deletes === 257) throw new DOMException("Injected failure", "QuotaExceededError");
          }
          return original.call(this, key);
        };
        try {
          await window.journal.replaceImportArchive({
            jobs: [{ url: "new" }],
            quarantine: [window.held("256", "replacement")],
          });
          await peerWrite;
        } finally {
          IDBObjectStore.prototype.delete = original;
          window.deletes = deletes;
        }
      }, fail);
    await assert.rejects(replace(true), /aborted/i);
    assert.equal(await a.evaluate(() => window.deletes), 257);
    assert.deepEqual(await snapshot(b), before);
    assert.ok(await a.evaluate(async () => {
      const { revisions } = await window.journal.readJournalSnapshot();
      return [...window.prior].every(([id, token]) => token && revisions.get(id) === token);
    }));
    await replace(false);
    await assert.rejects(
      a.evaluate(() => window.journal.releasePage("256", window.prior.get("256"))),
      /held page changed/i,
    );
    const after = await snapshot(b);
    assert.deepEqual(after, {
      jobs: [{ url: "new" }],
      quarantine: [
        { id: "256", input: { blob: "replacement" } },
        { id: "peer", input: { blob: "peer bytes" } },
      ],
    });
    // The last clear batch has finished when the replacement adds start.
    // An asynchronous duplicate-key failure must still roll everything back.
    await assert.rejects(
      a.evaluate(() => window.journal.replaceImportArchive({
        jobs: [],
        quarantine: [window.held("same", "1"), window.held("same", "2")],
      })),
      /ConstraintError|constraint|already exists/i,
    );
    assert.deepEqual(await snapshot(b), after);
    console.log("PASS batched clear and replacement aborts rolled back. Retry retained the peer write.");
  }
  assert.deepEqual(errors, []);
  await clear();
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
