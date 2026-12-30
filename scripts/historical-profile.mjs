// VITRINE_BROWSER=chromium node scripts/historical-profile.mjs [path-to-307861a]
// The optional directory supplies source only for shallow checkouts. Never
// accept an existing profile. Every client runs on disposable test data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { build } from "vite";

const revision = "307861a8e00cbe4066ad87cae5a2f58dab02aa5e";
const repo = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "vitrine-history-"));
const engine = { chromium, firefox, webkit }[process.env.VITRINE_BROWSER || "chromium"];
const origin = "https://history.invalid/";

// Pin the first cabinet's actual storage, ordering, grouping and reading
// preferences code. Build without running a historical config or installer.
async function stage() {
  const lib = join(root, "src/lib");
  await mkdir(lib, { recursive: true });
  for (const [name, hash] of Object.entries({
    "cabinet-store": "5f2c7cb51c449b924aeae973e2fe575872d14dacf62a96008352beb472cbe626",
    order: "d18adc03fb390a36dead1c02c333f492a354acffe35237f9cf90fcfa7a03829c",
    progress: "4e3936a2d0ad6e9b19bd614a816a45d04e7eb2b618862087ce299c1271d5ac4a",
    library: "40965b8ea45b071e60c4e0e583d1e3be329a946e88f724428a04ae66206dd105",
  })) {
    const path = "src/lib/" + name + ".ts";
    const bytes = process.argv[2]
      ? await readFile(join(process.argv[2], path))
      : execFileSync("git", ["show", revision + ":" + path], { cwd: repo });
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, path);
    await writeFile(join(root, path), bytes);
  }
  const entry = join(lib, "historical.ts");
  await writeFile(
    entry,
    'export * from "./cabinet-store"; export * from "./progress"; export {buildLibrary} from "./library";',
  );
  return entry;
}

async function bundle(entry, src) {
  const [{ output }] = await build({
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "error",
    resolve: { alias: { "@": src }, dedupe: ["react"] },
    build: { write: false, lib: { entry, name: "vitrine", formats: ["iife"] } },
  });
  return output.find((item) => item.type === "chunk").code;
}

async function launch(profile, script, operation) {
  const context = await engine.launchPersistentContext(join(root, profile), {
    headless: true,
    channel: engine === chromium ? "chromium" : undefined,
  });
  try {
    await context.route("**/*", (route) =>
      route.request().url() === origin
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
        : route.abort(),
    );
    const tab = await context.newPage();
    await tab.goto(origin);
    await tab.addScriptTag({ content: script });
    return await operation(tab);
  } finally {
    await context.close();
  }
}

async function inspect(tab, rawOnly = false) {
  return tab.evaluate(async (rawOnly) => {
    const api = window.vitrine;
    const transaction = IDBDatabase.prototype.transaction;
    let writes = 0;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (this.name === "vitrine" && tx.mode === "readwrite") writes++;
      return tx;
    };
    if (!rawOnly) await api.bootCabinet();
    const get = (req) =>
      new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const db = await get(indexedDB.open("vitrine"));
    const tx = db.transaction(["pieces", "shelves"]);
    const [pages, shelves] = await Promise.all(
      ["pieces", "shelves"].map((name) => get(tx.objectStore(name).getAll())),
    );
    db.close();
    const progress = api.readProgress();
    const chapter = api.buildLibrary(pages, shelves, new Set(progress.seen), "unsorted")[0]
      .chapters[0];
    const resume = progress.page[chapter.key];
    const rows = [];
    const view = rawOnly ? undefined : api.getCabinetSnapshot?.().pieces;
    for (const { blob, ...row } of pages.sort((a, b) => a.order - b.order)) {
      let bytes;
      try {
        bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
      } catch (error) {
        if (writes === 1 && error.name === "NotFoundError")
          throw Error("Blob unavailable immediately after legacy reorder.");
        throw error;
      }
      if (view && view.find((page) => page.id === row.id)?.order !== rows.length)
        throw Error("Current display order did not match the stored page sequence");
      if (!rawOnly) {
        const loaded = Array.from(new Uint8Array(await api.pieceBlob(row.id).arrayBuffer()));
        if (JSON.stringify(bytes) !== JSON.stringify(loaded))
          throw Error("Client loaded different bytes");
      }
      rows.push({ ...row, payload: bytes, type: blob.type });
    }
    return {
      version: db.version,
      writes,
      rows,
      shelves,
      resume,
      progress,
      raw: localStorage.getItem("vitrine-progress"),
    };
  }, rawOnly);
}

async function upgrade(profile, current, expected) {
  await launch(profile, current, async (tab) => {
    await tab.evaluate(async () => {
      const api = window.vitrine;
      await api.bootCabinet();
      if (!(api.storageSession.reason instanceof api.UpgradeRequired))
        throw Error("Expected a prompt before opening a historical cabinet");
    });
    assert.deepEqual(await inspect(tab, true), expected);
    await tab.evaluate(() => window.vitrine.upgradeCopiedCabinet());
    await assert.rejects(tab.evaluate(() => window.vitrine.readRawCabinet()));
    assert.deepEqual(await inspect(tab, true), { ...expected, version: 2 });
  });
}

try {
  const historical = await bundle(await stage(), join(root, "src"));
  const current = await bundle(join(repo, "scripts/restore-fixture.ts"), join(repo, "src"));
  const expected = await launch("original", historical, async (tab) => {
    await tab.evaluate(async () => {
      const api = window.vitrine;
      await api.bootCabinet();
      const shelf = await api.addShelf("Historical");
      const canvas = document.createElement("canvas");
      canvas.width = 3;
      canvas.height = 2;
      const pages = [];
      for (const order of [40, 41]) {
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = order === 40 ? "#120" : "#321";
        ctx.fillRect(0, 0, 3, 2);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve));
        pages.push(
          await api.addPiece({
            shelfId: shelf.id,
            title: "Chapter 1 image " + (order - 39),
            order,
            artist: "",
            notes: "First version",
            tags: ["archive"],
            sourcePage: "https://example.org/comic/test-chapter-1/",
            imageUrl: "https://example.org/" + order + ".png",
            host: "example.org",
            width: 3,
            height: 2,
            mime: blob.type,
            blob,
          }),
        );
      }
      const chapter = api.buildLibrary(pages, [shelf], new Set(), "unsorted")[0].chapters[0];
      api.writeProgress({
        ...api.readProgress(),
        seen: [pages[0].id],
        bookmarks: [pages[1].id],
        page: { [chapter.key]: pages[1].id },
      });
    });
    return inspect(tab);
  });
  assert.equal(expected.version, 1);
  assert.equal(expected.writes, 0);
  assert.deepEqual(expected.progress.bookmarks, [expected.rows[1].id]);
  assert.deepEqual(
    expected.rows.map((row) => row.order),
    [40, 41],
  );
  assert.equal(expected.resume, expected.rows[1].id);
  // Upgrade only a closed copy. Keep the original at v1 for rollback.
  await cp(join(root, "original"), join(root, "working"), { recursive: true });
  await upgrade("working", current, expected);
  const upgraded = { ...expected, version: 2 };
  const backup = await launch("working", current, async (tab) => {
    assert.deepEqual(await inspect(tab), upgraded);
    return tab.evaluate(async () => {
      const api = window.vitrine;
      const { pages, shelves, issues } = await api.readRawCabinet();
      if (issues.length) throw Error("Unexpected legacy record warning");
      const preferences = { "vitrine-progress": localStorage.getItem("vitrine-progress") };
      const file = await api.encodeBackup({
        pages,
        shelves,
        preferences,
        journal: { jobs: [], quarantine: [] },
      });
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    });
  });
  console.log(
    "PASS explicit upgrade of a 307861a copy preserved the rows without rewriting raw order, images or reading progress.",
  );
  await launch("restored", current, async (tab) => {
    await tab.evaluate(async (bytes) => {
      const api = window.vitrine;
      await api.bootCabinet();
      const copy = await api.decodeBackup(new Blob([new Uint8Array(bytes)]));
      await api.restoreCabinetCopy(copy, Object.keys(copy.preferences));
      // A cold launch can hide a lost live Blob. Decode the just-committed
      // images before any navigation, then refresh the in-memory projection.
      const { pages } = await api.readRawCabinet();
      for (const page of pages) {
        const image = await createImageBitmap(page.blob);
        image.close();
      }
      await api.refreshForImport();
    }, backup);
    assert.deepEqual(await inspect(tab), upgraded);
    console.log(
      "PASS live images decoded after commit and display ordering left both original records intact.",
    );
  });
  assert.deepEqual(await launch("restored", current, inspect), upgraded);
  console.log("PASS fresh backup restore preserved both original records and chapter resume.");
  // This client reports startup errors through React. Observe the actual
  // IndexedDB refusal and verify both saved records after its failed boot.
  await launch("working", historical, async (tab) => {
    const refused = await tab.evaluate(async (ids) => {
      const open = indexedDB.open.bind(indexedDB);
      let failure;
      indexedDB.open = (...args) => {
        const request = open(...args);
        request.addEventListener("error", () => { failure = request.error.name; });
        return request;
      };
      await window.vitrine.bootCabinet();
      return failure === "VersionError" && ids.every(id => !window.vitrine.pieceBlob(id));
    }, expected.rows.map(row => row.id));
    assert.equal(refused, true);
    assert.deepEqual(await inspect(tab, true), upgraded);
  });
  console.log("PASS 307861a refused the upgraded copy and left both records untouched.");
  // Only the preserved v1 profile can supply the historical rollback.
  await cp(join(root, "original"), join(root, "rollback"), { recursive: true });
  const normalized = {
    ...expected,
    rows: expected.rows.map((row, order) => ({ ...row, order })),
  };
  try {
    const reopened = await launch("rollback", historical, inspect);
    assert.deepEqual(reopened, { ...normalized, writes: 1 });
    console.log("PASS 307861a could read both images immediately after rewriting page order.");
  } catch (error) {
    // Do not claim a usable downgrade on WebKit. Only the historical
    // writer can hit this known failure. Both cold reads below must pass.
    if (
      engine !== webkit ||
      !error.message.includes("Blob unavailable immediately after legacy reorder.")
    )
      throw error;
    console.warn("LIMIT WebKit lost live image access in 307861a after the startup rewrite.");
  }
  await upgrade("rollback", current, normalized);
  assert.deepEqual(await launch("rollback", current, inspect), { ...normalized, version: 2 });
  assert.deepEqual(await launch("original", current, tab => inspect(tab, true)), expected);
  assert.deepEqual(await launch("restored", current, inspect), upgraded);
  console.log(
    "PASS cold reads verified normalized order only on the rollback copy and unchanged original and restored profiles.",
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
