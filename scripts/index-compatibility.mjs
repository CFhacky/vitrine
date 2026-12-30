// VITRINE_BROWSER=chromium node scripts/index-compatibility.mjs
// Two connections in a disposable database. No production schema or cabinet access.
import assert from "node:assert/strict";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const browser = await launchFixtureBrowser();
try {
  const tab = await browser.newPage();
  const origin = "https://index-compatibility.invalid/";
  await tab.route("**/*", (route) =>
    route.request().url() === origin
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
      : route.abort(),
  );
  await tab.goto(origin);
  const result = await tab.evaluate(async () => {
    const name = "compatibility-" + crypto.randomUUID();
    const request = (req) =>
      new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const done = (tx) =>
      new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new DOMException("Stopped", "AbortError"));
      });
    // Mirror index-migration.mjs but use real key ordering, distinct repair
    // bytes and nested originals. The index must never copy these attachments.
    const project = ({ id, title, order, shelfId, sourceDigest, imageRevision }) => ({
      id,
      title,
      order,
      shelfId,
      sourceDigest,
      imageRevision,
    });
    const key = (n) => "p-" + String(n).padStart(4, "0");
    const originals = new Map();
    for (const source of ["active", "history", "leaf", "attachment"]) {
      const blob = new Blob([source + " bytes"]);
      const bytes = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      const sourceDigest = Array.from(new Uint8Array(bytes), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      originals.set(source, { blob, sourceDigest });
    }
    const expected = new Map();
    for (let n = 0; n < 257; n++) {
      const id = key(n * 2);
      expected.set(id, {
        id,
        title: "Page " + n,
        order: n,
        shelfId: "s",
        ...originals.get("active"),
      });
    }
    const attachment = originals.get("attachment");
    Object.assign(expected.get(key(0)), {
      imageRevision: "r1",
      imageHistory: [{ ...originals.get("history"), revision: "r1" }],
      originals: [
        {
          id: "nested",
          title: "Leaf",
          ...originals.get("leaf"),
          pdfSource: { blob: attachment.blob, digest: attachment.sourceDigest, name: "test.pdf" },
        },
      ],
    });
    function reindex(tx, firstBatch) {
      const gallery = tx.objectStore("gallery");
      gallery.clear();
      function scan(range) {
        const read = tx.objectStore("pages").getAll(range, 128);
        read.onsuccess = () => {
          const batch = read.result;
          for (const row of batch) gallery.add(project(row));
          if (!range && firstBatch?.() === false) return;
          if (batch.length === 128) scan(IDBKeyRange.lowerBound(batch.at(-1).id, true));
        };
      }
      scan();
    }
    const init = indexedDB.open(name, 1);
    init.onupgradeneeded = () => init.result.createObjectStore("pages", { keyPath: "id" });
    let db = await request(init),
      older;
    const stores = ["pages", "gallery"];
    const timings = {};
    let checks = 0;
    async function audit(indexed = true) {
      // Both stores must be examined in one transaction. Count alone cannot
      // distinguish a stale projection from an equal-size replacement.
      const tx = db.transaction(indexed ? stores : "pages");
      const [rows, gallery] = await Promise.all([
        request(tx.objectStore("pages").getAll()),
        indexed ? request(tx.objectStore("gallery").getAll()) : [],
      ]);
      if (rows.length !== expected.size || (indexed && gallery.length !== rows.length))
        throw Error("Inventory changed");
      const byId = new Map(gallery.map((row) => [row.id, JSON.stringify(row)]));
      let changed = 0,
        missing = 0;
      for (const row of rows) {
        const prior = expected.get(row.id);
        if (JSON.stringify(row) !== JSON.stringify(prior)) throw Error("Metadata changed");
        for (const payload of [
          row,
          ...(row.imageHistory ?? []),
          ...(row.originals ?? []),
          ...(row.originals?.map((r) => r.pdfSource) ?? []),
        ]) {
          const source = Array.from(originals.values()).find(
            (o) => o.sourceDigest === (payload.sourceDigest ?? payload.digest),
          );
          if (!source || (await payload.blob.text()) !== (await source.blob.text()))
            throw Error("Payload changed");
          checks++;
        }
        if (!byId.has(row.id)) missing++;
        else if (byId.get(row.id) !== JSON.stringify(project(row))) changed++;
        byId.delete(row.id);
      }
      return [changed, missing, byId.size];
    }
    try {
      const seed = db.transaction("pages", "readwrite");
      const seeded = done(seed);
      for (const row of expected.values()) seed.objectStore("pages").add(row);
      await seeded;
      let blocked = false,
        notified = false;
      db.onversionchange = (e) => {
        notified = e.newVersion === 2;
      };
      const upgrade = indexedDB.open(name, 2);
      upgrade.onblocked = () => {
        blocked = true;
        db.close();
      };
      upgrade.onupgradeneeded = () => {
        upgrade.result.createObjectStore("gallery", { keyPath: "id" });
        reindex(upgrade.transaction);
      };
      db = await request(upgrade);
      const initial = await audit();
      // An older client can still open without a version. Its writes update
      // only pages. Change three keys behind a completed batch's watermark.
      older = await request(indexedDB.open(name));
      const first = await request(db.transaction("pages").objectStore("pages").getAll(null, 128));
      const boundary = IDBKeyRange.lowerBound(first.at(-1).id, true);
      const edit = older.transaction("pages", "readwrite");
      const edited = done(edit);
      const pages = edit.objectStore("pages");
      pages.delete(key(4));
      expected.delete(key(4));
      const insert = { ...expected.get(key(6)), id: key(3), title: "Inserted" };
      const rename = { ...expected.get(key(0)), title: "Renamed" };
      for (const row of [insert, rename]) {
        pages.put(row);
        expected.set(row.id, row);
      }
      await edited;
      const tail = await request(db.transaction("pages").objectStore("pages").getAll(boundary));
      const stale = [...first, ...tail].map(project);
      const index = await request(db.transaction("gallery").objectStore("gallery").getAll());
      const falseMatch = JSON.stringify(stale) === JSON.stringify(index);
      const drift = await audit();
      const interrupted = db.transaction(stores, "readwrite");
      const stopped = done(interrupted).then(
        () => false,
        (e) => e.name === "AbortError",
      );
      reindex(interrupted, () => {
        interrupted.abort();
        return false;
      });
      if (!(await stopped)) throw Error("Rebuild did not abort");
      const afterAbort = await audit();
      // A page-only write queued behind a successful rebuild can immediately
      // invalidate it. Rebuilding once cannot make an old writer compatible.
      let pending;
      const rebuild = db.transaction(stores, "readwrite");
      const rebuilt = done(rebuild);
      reindex(rebuild, () => {
        const peer = older.transaction("pages", "readwrite");
        pending = done(peer);
        const moved = { ...expected.get(key(512)), shelfId: "moved" };
        peer.objectStore("pages").put(moved);
        expected.set(moved.id, moved);
      });
      await rebuilt;
      await pending;
      const queued = await audit();
      older.close();
      const start = performance.now();
      const repair = db.transaction(stores, "readwrite");
      const repaired = done(repair);
      reindex(repair);
      await repaired;
      timings.rebuildMs = Math.round(performance.now() - start);
      db.close();
      db = await request(indexedDB.open(name));
      const final = await audit();
      db.close();
      const rollback = indexedDB.open(name, 3);
      rollback.onupgradeneeded = () => rollback.result.deleteObjectStore("gallery");
      db = await request(rollback);
      if (db.objectStoreNames.contains("gallery")) throw Error("Index retained");
      await audit(false);
      const pinned = await request(indexedDB.open(name, 1)).then(
        (old) => {
          old.close();
          return "opened";
        },
        (e) => e.name,
      );
      return {
        blocked,
        notified,
        pinned,
        initial,
        falseMatch,
        drift,
        afterAbort,
        queued,
        final,
        checks,
        timings,
      };
    } finally {
      older?.close();
      db.close();
      await request(indexedDB.deleteDatabase(name));
    }
  });
  assert.ok(result.blocked && result.notified && result.falseMatch);
  assert.equal(result.pinned, "VersionError");
  assert.deepEqual(result.initial, [0, 0, 0]);
  assert.deepEqual(result.drift, [1, 1, 1]);
  assert.deepEqual(result.afterAbort, result.drift);
  assert.deepEqual(result.queued, [1, 0, 0]);
  assert.deepEqual(result.final, [0, 0, 0]);
  assert.equal(result.checks, 6 * 260);
  console.log(
    "PASS stale cursor, peer writes and forward rollback [changed, missing, extra]",
    result,
  );
} finally {
  await browser.close();
}
