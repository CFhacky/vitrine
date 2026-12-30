// Run with node scripts/audit-browser.mjs --storage-gate. Two real React
// consumers must stop editing when either IndexedDB connection is outdated.
import assert from "node:assert/strict";
import { fillPreferenceStorage } from "./restore-quota.mjs";

export async function checkStorageGate(freshCabinet) {
  const paste = (page, url) => page.evaluate((url) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", url);
    // Firefox ignores constructor-supplied ClipboardEvent data.
    const event = new Event("paste", { cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    return window.dispatchEvent(event);
  }, url);
  const stored = (page) => page.evaluate(() => Object.entries(localStorage).sort());
  const narrow = async page => {
    await page.setViewportSize({ width: 320, height: 240 });
    await page.evaluate(() => document.documentElement.style.fontSize = "200%");
    await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
      document.documentElement.style.fontSize = "200%";
    }));
  };
  const check = async (page, guidance, action = "Reload Vitrine") => {
    const alert = page.getByRole("alert");
    await alert.waitFor({ timeout: 5000 });
    assert.match(await alert.innerText(), guidance);
    assert(await alert.evaluate(el => el === document.activeElement));
    if (page.viewportSize().width === 320) {
      assert(await alert.evaluate(el => {
        const box = el.querySelector("h1").getBoundingClientRect();
        return box.top >= -1 && box.bottom <= innerHeight + 1 &&
          getComputedStyle(el.querySelector("p")).fontSize === "32px" &&
          document.documentElement.scrollWidth <= innerWidth;
      }), "Start the enlarged recovery notice at the heading, including after reload.");
      assert.match(await alert.innerText(), /Do not clear site data/);
    }
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.equal(await page.getByRole("button").count(), 1);
    assert.doesNotMatch(await page.locator("body").innerText(), /Start your collection|cabinet is empty|private-fixture/);
    await page.keyboard.press("?");
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.equal(await paste(page, "https://example.invalid/stale"), true, "Stale tab claimed paste");
    await page.keyboard.press("Tab");
    const retry = page.getByRole("button", { name: action });
    assert(await retry.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight + 1 && el.scrollHeight <= el.clientHeight + 1;
    }));
    assert.match(await retry.evaluate(el =>
      document.getElementById(el.getAttribute("aria-describedby"))?.innerText), guidance);
  };
  if (process.argv.includes("--newer-journal-upgrade"))
    return blockedUpgrade(freshCabinet, check, stored, true);
  await blockedUpgrade(freshCabinet, check, stored);
  if (process.argv.includes("--blocked-upgrade")) return;
  await blockedUpgrade(freshCabinet, check, stored, true);
  await damagedCheckpoints(freshCabinet);
  for (const name of ["vitrine", "vitrine-imports"]) {
    const page = await freshCabinet();
    const peer = await freshCabinet(page.context());
    await narrow(page);
    await page.getByRole("button", { name: "Cabinet backup" }).press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await page.keyboard.press("Tab");
    assert(await dialog.evaluate(el => el.contains(document.activeElement)));
    await peer.evaluate(() => { window.holdImport = true; });
    assert.equal(await paste(peer, "https://example.invalid/active"), false);
    await peer.waitForFunction(() => window.pendingImport && localStorage.getItem("vitrine-url"));
    await peer.evaluate(() => localStorage.setItem("vitrine-dismissed", "keep"));
    // A second WebKit process may observe the peer's storage events later.
    await page.waitForFunction(() => localStorage.getItem("vitrine-dismissed") === "keep" &&
      localStorage.getItem("vitrine-url") && localStorage.getItem("vitrine-waiting-v1"));
    const before = await stored(page);
    await peer.evaluate(name => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, name === "vitrine" ? 3 : 2);
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    }), name);
    await check(page, /Library storage changed/);
    await check(peer, /Library storage changed/);
    assert(await peer.evaluate(() => window.pendingImport.aborted));
    assert.deepEqual(await stored(page), before);
    await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
    await check(page, /needs a newer Vitrine.*Update the app.*same browser profile/);
    assert.deepEqual(await stored(page), before, "Incompatible startup mutated preferences or queue");
    await page.context().close();
    console.log("PASS", name, "upgrade closed dialogs, aborted active import and blocked stale shortcuts, paste and preference writes.");
  }

  const failed = await freshCabinet();
  await narrow(failed);
  await failed.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...options) {
      if (name === "vitrine") throw Error("private-fixture/failed.db");
      return open.call(this, name, ...options);
    };
  });
  await failed.reload();
  await check(failed, /could not open your library/);
  // Reload by keyboard into a failure in the restore checkpoint store,
  // before either library database can open. Keep raw errors out of the UI.
  await failed.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...options) {
      if (name === "vitrine-restore") throw Error("private-fixture/restore.db");
      return open.call(this, name, ...options);
    };
  });
  await Promise.all([failed.waitForEvent("load"), failed.keyboard.press("Enter")]);
  await check(failed, /could not check for an interrupted restore/);
  await failed.context().close();
  console.log("PASS cabinet and recovery store failures keep enlarged guidance and keyboard reload without private diagnostics.");
  await checkPendingRestore(freshCabinet);
}

// Seed the state after the journal commit or cabinet commit, then reload
// the actual React entry. A newer journal must defer the entire recovery.
async function checkPendingRestore(freshCabinet) {
  for (const mode of ["rollback", "committed", "newer-journal"]) {
    const page = await freshCabinet();
    const checkpoint = (seed) => page.evaluate(async ({seed, mode}) => {
      const id = "restore-test";
      const committed = mode !== "rollback";
      const change = { key: "vitrine-theme", before: "archive", after: "midnight" };
      const row = (name, table, key, data) =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open(name);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction(table, seed ? "readwrite" : "readonly");
            const store = tx.objectStore(table);
            const req = seed
              ? table === "plans" ? store.put(data, key) : store.put(data)
              : store.get(key);
            tx.oncomplete = () => resolve(req.result);
            tx.onabort = () => reject(tx.error);
            db.close();
          };
        });
      if (seed) localStorage.setItem(change.key, committed ? change.before : change.after);
      const plan = await row("vitrine-restore", "plans", "pending", {id, changes:[change]});
      const job = await row("vitrine-imports", "jobs", "chapter", {
        url: "chapter", expected: [], missing: [], state: "complete", _restoreId: id,
      });
      const shelf = await row("vitrine", "shelves", "unsorted", {
        id: "unsorted", name: "Unsorted", createdAt: 0, ...(committed ? { _restoreId: id } : {}),
      });
      if (seed && mode === "newer-journal") {
        await new Promise((resolve, reject) => {
          const open = indexedDB.open("vitrine-imports", 2);
          open.onsuccess = () => { open.result.close(); resolve(); };
          open.onerror = () => reject(open.error);
        });
      }
      return [plan?.id, job?.url, shelf?._restoreId, localStorage.getItem(change.key)];
    }, {seed, mode});
    await checkpoint(true);
    await page.reload();
    if (mode === "newer-journal") {
      await page.getByText(/needs a newer Vitrine/).waitFor();
      assert.deepEqual(await checkpoint(false), ["restore-test", "chapter", "restore-test", "archive"]);
    } else {
      await page.getByText(mode === "committed" ? /Recovered a completed restore/ : /Interrupted restore rolled back/).waitFor();
      assert.deepEqual(await checkpoint(false), mode === "committed"
        ? [undefined, "chapter", undefined, "midnight"]
        : [undefined, undefined, undefined, "archive"]);
    }
    await page.context().close();
    console.log("PASS pending restore", mode, "checked on real editor startup.");
  }
}

async function damagedCheckpoints(freshCabinet) {
  const change = { key: "vitrine-theme", before: "archive", after: "midnight" };
  const pending = [
    null,
    undefined,
    { id: "restore-test", changes: [change, { ...change, after: "mono" }] },
    { id: "restore-test", changes: [{ ...change, key: "vitrine-url" }] },
    { id: "restore-test", changes: [{ ...change, after: "private-fixture" }] },
    { id: "restore-test", changes: [{ key: "vitrine-progress", before: null, after: "private-fixture{" }] },
  ];
  const page = await freshCabinet();
  // A stored undefined is distinct from an absent key in IndexedDB.
  const inspect = (write, value) => page.evaluate(async ({ write, value }) => {
    if (write) {
      localStorage.setItem("vitrine-theme", "midnight");
      localStorage.setItem("vitrine-url", "midnight");
    }
    return new Promise((resolve, reject) => {
      const open = indexedDB.open("vitrine-restore");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction("plans", write ? "readwrite" : "readonly");
        const plans = tx.objectStore("plans");
        if (write) plans.put(value, "pending");
        const rows = plans.getAll("pending");
        tx.oncomplete = () => resolve([
          rows.result, localStorage.getItem("vitrine-theme"), localStorage.getItem("vitrine-url"),
        ]);
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    });
  }, { write, value });
  for (const value of pending) {
    await inspect(true, value);
    await page.reload();
    const alert = page.getByRole("alert");
    await alert.waitFor({ timeout: 5000 });
    assert.match(await alert.innerText(), /restore checkpoint/i);
    assert.doesNotMatch(await alert.innerText(), /private-fixture/);
    assert.deepEqual(await inspect(false), [[value], "midnight", "midnight"]);
    assert.equal(await page.getByRole("button", { name: "Cabinet backup" }).count(), 0);
  }
  console.log("PASS unreadable recovery plans retained without editor startup or preference writes.");

  // Before may be unreadable. Rollback must still preserve the exact bytes.
  // Browser quota errors include the storage key, which can contain a private shelf name.
  const key = "vitrine-reader:private-fixture";
  const before = "private-fixture{" + "x".repeat(128 * 1024);
  const recovery = { id: "rollback-test", changes: [{ key, before, after: null }] };
  await inspect(true, recovery);
  const freeSpace = await fillPreferenceStorage(page);
  await page.reload();
  const alert = page.getByRole("alert");
  await alert.waitFor({timeout: 5000});
  assert.doesNotMatch(await alert.innerText(), /private-fixture/);
  assert.match(await alert.innerText(), /quota.*free space.*reload/i);
  assert.deepEqual((await inspect(false))[0], [recovery]);
  await freeSpace();
  await page.reload();
  await page.getByText(/Interrupted restore rolled back/).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), before);
  assert.deepEqual((await inspect(false))[0], []);
  await page.context().close();
  console.log("PASS quota failure hid the shelf key, retained the plan and retried legacy bytes exactly.");
}

// Keep a real v1 writer open in a disposable peer. Closing it must leave
// the old catalog intact until the keyboard user explicitly retries.
async function blockedUpgrade(freshCabinet, check, stored, newerJournal = false) {
  const page = await freshCabinet();
  const context = page.context();
  try {
    const legacy = await context.newPage();
    const origin = new URL(page.url()).origin;
    assert.equal(origin, "https://vitrine.test");
    await legacy.route("**/*", (route) =>
      route.request().url() === origin + "/legacy"
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
        : route.abort());
    await legacy.goto(origin + "/legacy");
    await legacy.evaluate(async () => {
      const read = window.requestResult = (req) => new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await read(indexedDB.deleteDatabase("vitrine"));
      const req = indexedDB.open("vitrine", 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("pieces", { keyPath: "id" });
        req.result.createObjectStore("shelves", { keyPath: "id" })
          .add({ id: "kept", name: "private-fixture", createdAt: 1 });
      };
      const db = await read(req);
      db.onversionchange = () => { window.blockingUpgrade = true; };
      window.release = async () => {
        db.close();
        const original = await read(indexedDB.open("vitrine", 1));
        original.close();
      };
    });
    const before = await stored(page);
    await page.setViewportSize({ width: 320, height: 240 });
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.style.fontSize = "200%";
        document.body.style.fontSize = "1rem";
      });
    });
    await page.reload();
    await legacy.waitForFunction(() => window.blockingUpgrade);
    await check(page, /upgrade is waiting.*saves finish.*Close other Vitrine tabs, then reload/);
    await legacy.evaluate(() => window.release());
    assert.deepEqual(await stored(page), before);
    await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
    const consent = () => check(page,
      /Older versions cannot open.*untouched backup.*separate profile copy.*close this tab without upgrading/,
      "Upgrade this copy");
    await consent();
    if (newerJournal) {
      // A peer upgrades only the journal while the copy offer is visible.
      await legacy.evaluate(async () => {
        const db = await window.requestResult(indexedDB.open("vitrine-imports", 2));
        db.close();
      });
      await page.keyboard.press("Enter");
      await page.getByText(/needs a newer Vitrine/).waitFor();
      await check(page, /needs a newer Vitrine.*Update the app.*same browser profile/);
      await legacy.evaluate(() => window.release());
      assert.deepEqual(await stored(page), before);
      console.log("PASS newer journal refused keyboard upgrade, v1 cabinet still opens and preferences are intact.");
      return;
    }
    // Leave the offer without accepting. The previous build can still open
    // its v1 stores and the next visit must ask again.
    await page.keyboard.press("Escape");
    await page.goto("about:blank");
    await legacy.evaluate(() => window.release());
    await page.goto(origin);
    await consent();
    assert.deepEqual(await stored(page), before);

    // Another old writer acquires the library while consent is visible.
    await legacy.evaluate(async () => {
      window.reopened = await window.requestResult(indexedDB.open("vitrine", 1));
    });
    await page.keyboard.press("Enter");
    await page.getByText(/Upgrade could not finish/).waitFor();
    await check(page, /Upgrade could not finish.*Close other Vitrine tabs/);
    await legacy.evaluate(async () => {
      window.reopened.close();
      await window.release();
    });
    assert.deepEqual(await stored(page), before);
    await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
    await consent();
    await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    const result = await legacy.evaluate(async () => {
      const read = window.requestResult;
      const previous = await read(indexedDB.open("vitrine", 1)).then(
        db => { db.close(); return "opened"; }, error => error.name);
      const db = await read(indexedDB.open("vitrine", 2));
      const { name } = await read(db.transaction("shelves").objectStore("shelves").get("kept"));
      db.close();
      return [previous, name];
    });
    assert.deepEqual(result, ["VersionError", "private-fixture"]);
    console.log("PASS v1 copy declined, blocked before and after consent, keyboard upgrade retained the shelf and refused a later v1 open.");
  } finally {
    await context.close();
  }
}
