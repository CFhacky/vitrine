// Isolated IndexedDB experiment. Never opens the cabinet or changes its version.
// VITRINE_BROWSER=chromium node scripts/index-migration.mjs [1000] [batch|cursor]
import assert from "node:assert/strict";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const count = Number(process.argv[2] || 1000);
assert.ok([50, 1000, 5000].includes(count));
const strategy = process.argv[3] || "batch";
assert.ok(["batch", "cursor"].includes(strategy));
const browser = await launchFixtureBrowser();
try {
  const tab = await browser.newPage();
  const origin = "https://index-fixture.invalid/";
  await tab.route("**/*", (route) =>
    route.request().url() === origin
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
      : route.abort(),
  );
  await tab.goto(origin);
  const result = await tab.evaluate(
    async ({ count, strategy }) => {
      const name = "index-study-" + crypto.randomUUID();
      const times = {};
      const request = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const finished = (tx) =>
        new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error || new DOMException("Stopped", "AbortError"));
        });
      async function timed(label, fn) {
        const start = performance.now();
        const value = await fn();
        times[label] = Math.round(performance.now() - start);
        return value;
      }
      async function refused(fn, code) {
        try {
          await fn();
        } catch (e) {
          if (e.name === code) return;
          throw e;
        }
        throw Error("Expected " + code);
      }
      const hash = async (blob) =>
        Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
      // Keep a bounded gallery projection. Copying all metadata carries
      // repair history and PDF Blobs into the index on joined pages.
      const project = ({ id, title, order, shelfId, sourceDigest, imageRevision }) => ({
        id,
        title,
        order,
        shelfId,
        sourceDigest,
        imageRevision,
      });
      const open = async (version, interrupt = false) => {
        const req = indexedDB.open(name, version);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (version === 1) {
            db.createObjectStore("pages", { keyPath: "id" });
            return;
          }
          if (version === 3) {
            db.deleteObjectStore("gallery");
            return;
          }
          const index = db.createObjectStore("gallery", { keyPath: "id" });
          const pages = req.transaction.objectStore("pages");
          let seen = 0;
          const add = (row) => {
            index.add(project(row));
            if (++seen === count / 2 && interrupt) {
              req.transaction.abort();
              return false;
            }
            return true;
          };
          if (strategy === "cursor") {
            const cursor = pages.openCursor();
            cursor.onsuccess = () => {
              const row = cursor.result;
              if (row && add(row.value)) row.continue();
            };
            return;
          }
          // Schedule the next bounded read while the upgrade transaction is
          // active. Exclude the last key so no row is indexed twice.
          function scan(range) {
            const batch = pages.getAll(range, 128);
            batch.onsuccess = () => {
              const rows = batch.result;
              if (!rows.length || !rows.every(add)) return;
              scan(IDBKeyRange.lowerBound(rows.at(-1).id, true));
            };
          }
          scan();
        };
        return request(req);
      };
      let db = await open(1);
      const canvas = document.createElement("canvas");
      canvas.width = 240;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      const samples = [];
      for (let n = 0; n < 50; n++) {
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, 240, 360);
        ctx.fillStyle = "black";
        ctx.font = "bold 42px sans-serif";
        ctx.fillText("Plate " + n, 15, 100);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"));
        samples.push({ blob, sourceDigest: await hash(blob) });
      }
      const rows = Array.from({ length: count }, (_, id) => {
        const sample = samples[id % samples.length];
        return {
          id,
          title: "Plate " + id,
          order: id,
          shelfId: String(Math.floor(id / 50)),
          imageRevision: "v1",
          ...sample,
          ...(id % 50 ? {} : { imageHistory: [sample] }),
        };
      });
      function write(batch, indexed, interrupt = false) {
        const tx = db.transaction(indexed ? ["pages", "gallery"] : ["pages"], "readwrite");
        const done = finished(tx);
        for (const row of batch) {
          const put = tx.objectStore("pages").put(row);
          if (interrupt) {
            put.onsuccess = () => tx.abort();
            break;
          }
          if (indexed) tx.objectStore("gallery").put(project(row));
        }
        return done;
      }
      const all = (store) => request(db.transaction(store).objectStore(store).getAll());
      async function check(expected, indexed) {
        const pages = await all("pages");
        const index = indexed ? await all("gallery") : [];
        if (pages.length !== expected.length || (indexed && index.length !== expected.length))
          throw Error("Inventory changed");
        for (const [i, row] of pages.entries()) {
          const meta = JSON.stringify(project(expected[i]));
          if (
            JSON.stringify(project(row)) !== meta ||
            (indexed && JSON.stringify(index[i]) !== meta)
          )
            throw Error("Metadata mismatch at " + i);
          if ((await hash(row.blob)) !== row.sourceDigest) throw Error("Original changed");
          if (row.imageHistory?.length !== expected[i].imageHistory?.length)
            throw Error("History missing");
          if (
            row.imageHistory &&
            (await hash(row.imageHistory[0].blob)) !== expected[i].sourceDigest
          )
            throw Error("History changed");
        }
      }
      try {
        await timed("seed", () => write(rows, false));
        const batch = rows.slice(0, 50);
        await timed("write50", () => write(batch, false));
        db.close();
        await refused(() => open(2, true), "AbortError");
        db = await open(1);
        if (db.objectStoreNames.contains("gallery")) throw Error("Partial index");
        await check(rows, false);
        db.close();
        db = await timed("upgrade", () => open(2));
        await timed("readIndex", () => all("gallery"));
        await timed("readPages", () => all("pages"));
        const updated = batch.map((row) => ({ ...row, title: "Edited " + row.id }));
        await refused(() => write(updated, true, true), "AbortError");
        await check(rows, true);
        await timed("write50Indexed", () => write(updated, true));
        rows.splice(0, 50, ...updated);
        await check(rows, true);
        db.close();
        // IndexedDB cannot downgrade in place. An unchanged old client which
        // pins version 1 cannot open the upgraded database, even after rollback.
        await refused(() => open(1), "VersionError");
        // A version-aware fallback can still read the original object
        // store after upgrade. Test it before removing the projection.
        db = await request(indexedDB.open(name));
        await check(rows, false);
        db.close();
        db = await open(3);
        if (db.objectStoreNames.contains("gallery")) throw Error("Index still present");
        await check(rows, false);
        db.close();
        await refused(() => open(1), "VersionError");
        return { count, strategy, originalChecks: 5 * count, times, oldClient: "VersionError" };
      } finally {
        db.close();
        await request(indexedDB.deleteDatabase(name));
      }
    },
    { count, strategy },
  );
  console.log(
    "PASS interrupted upgrade, atomic writes, forward rollback and old-client refusal",
    result,
  );
} finally {
  await browser.close();
}
