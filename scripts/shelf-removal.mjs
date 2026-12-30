// VITRINE_BROWSER=chromium node scripts/shelf-removal.mjs
// Two real tabs share only this disposable fixture's IndexedDB.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".remove-shelf-"));
const origin = "https://shelf.test";
let browser;
try {
  await writeFile(join(dir, "index.html"), '<script type="module" src="./entry.ts"></script>');
  await writeFile(
    join(dir, "entry.ts"),
    `
    import * as db from "../src/lib/cabinet-store";
    import { pageDigest } from "../src/lib/page-digest";
    window.input = async (shelfId, title) => {
      const blob = new Blob([title], { type: "image/png" });
      const pdf = new Blob(["source " + title], { type: "application/pdf" });
      const image = { width: 1, height: 1, mime: blob.type, blob, sourceDigest: await pageDigest(blob) };
      const page = { ...image, shelfId, title, artist: "", tags: [], notes: "note " + title,
        sourcePage: title, imageUrl: title, host: "" };
      return {
        ...page,
        originals: [{ ...page, id: "child " + title, order: 0, savedAt: 0, bytes: blob.size,
          pdfSource: { blob: pdf, name: "test.pdf", digest: await pageDigest(pdf) } }],
        imageRevision: "revision",
        imageHistory: [{ ...image, revision: "revision", bytes: blob.size }],
      };
    };
    window.add = async (...args) => (await db.addPiece(await window.input(...args))).id;
    db.bootCabinet().then(() => { window.db = db; });
  `,
  );
  await build({
    root: dir,
    configFile: false,
    logLevel: "error",
    resolve: { alias: { "@": join(root, "src") } },
  });
  browser = await launchFixtureBrowser();
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || !/^\/(assets\/[\w.-]+)?$/.test(url.pathname)) return route.abort();
    return route.fulfill({
      path: join(dir, "dist", url.pathname === "/" ? "index.html" : url.pathname),
    });
  });
  async function tab() {
    const page = await context.newPage();
    await page.goto(origin);
    await page.waitForFunction(() => !!window.db);
    return page;
  }
  const first = await tab();
  const shelf = await first.evaluate(async () => (await window.db.addShelf("Shared")).id);
  const removed = await first.evaluate((id) => window.add(id, "removed"), shelf);
  const second = await tab();
  await second.evaluate((id) => window.db.removePiece(id), removed);
  await second.evaluate((id) => window.add(id, "new"), shelf);
  await first.evaluate((id) => window.db.removeShelf(id), shelf);
  async function inventory() {
    return first.evaluate(async () => {
      const { pages, shelves, issues } = await window.db.readRawCabinet();
      const rows = await Promise.all(
        pages.map(async (p) => [
          p.title,
          p.shelfId,
          p.notes,
          await p.blob.text(),
          await p.imageHistory[0].blob.text(),
          p.originals[0].shelfId,
          await p.originals[0].blob.text(),
          await p.originals[0].pdfSource.blob.text(),
        ]),
      );
      return { shelves: shelves.map((s) => s.name).sort(), issues, rows: rows.sort() };
    });
  }
  assert.deepEqual(
    await first.evaluate(() => window.db.getCabinetSnapshot().pieces.map((p) => p.title)),
    ["new"],
  );
  await first.reload();
  await first.waitForFunction(() => !!window.db);
  assert.deepEqual(await inventory(), {
    shelves: ["Unsorted"],
    issues: [],
    rows: [["new", "unsorted", "note new", "new", "new", "unsorted", "new", "source new"]],
  });
  console.log(
    "PASS shelf removal keeps arrivals, deletion, originals, PDF and history after reload.",
  );

  const next = await first.evaluate(async () => {
    const { id } = await window.db.addShelf("Busy");
    await window.add(id, "old");
    return id;
  });
  await second.reload();
  await second.waitForFunction(() => !!window.db);
  // Pause after the initial read, outside the write transaction.
  async function withConcurrentEdit(change) {
    await first.evaluate((id) => {
      window.resume = null;
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        Blob.prototype.arrayBuffer = read;
        await new Promise((resolve) => {
          window.resume = resolve;
        });
        return read.call(this);
      };
      window.pending = window.db.removeShelf(id).then(
        () => "deleted",
        (e) => e.message,
      );
    }, next);
    await first.waitForFunction(() => !!window.resume);
    await second.evaluate(change, next);
    return first.evaluate(() => {
      window.resume();
      return window.pending;
    });
  }
  assert.match(await withConcurrentEdit((id) => window.add(id, "late")), /changed/i);
  assert.deepEqual(
    (await inventory()).rows.map((row) => row.slice(0, 2)),
    [
      ["late", next],
      ["new", "unsorted"],
      ["old", next],
    ],
  );
  assert.equal(
    await withConcurrentEdit(async () => {
      const old = window.db.getCabinetSnapshot().pieces.find((p) => p.title === "old");
      await window.db.updatePiece(old.id, { notes: "concurrent edit" });
    }),
    "deleted",
  );
  await first.reload();
  await first.waitForFunction(() => !!window.db);
  const saved = await inventory();
  assert.deepEqual(saved.shelves, ["Unsorted"]);
  assert.deepEqual(saved.issues, []);
  assert.equal(saved.rows.find((row) => row[0] === "old")[2], "concurrent edit");
  assert.ok(
    saved.rows.length === 3 &&
      saved.rows.every((row) => row[1] === "unsorted" && row[5] === "unsorted"),
  );
  console.log(
    "PASS arrival during detach rolls back the shelf and all moves, retry preserves all rows and concurrent edits.",
  );
  // Tab two still knows the deleted shelf. Never save the valid half of
  // a batch when another page (or its nested original) has lost its shelf.
  for (const nested of [false, true]) {
    const error = await second.evaluate(
      async ({ id, nested }) => {
        const valid = await window.input("unsorted", "valid");
        const stale = await window.input(id, "stale");
        if (nested) stale.shelfId = "unsorted";
        return window.db.addPiecesBatch([valid, stale]).then(
          () => "unexpected success",
          (err) => err.message,
        );
      },
      { id: next, nested },
    );
    assert.match(error, /shelf.*changed/i);
    assert.deepEqual(await inventory(), saved);
  }
  await second.reload();
  await second.waitForFunction(() => !!window.db);
  const retry = await second.evaluate(async () => {
    const fresh = await window.input("unsorted", "valid");
    return (await window.db.addPiecesBatch([fresh, fresh])).map((p) => p.shelfId);
  });
  assert.deepEqual(retry, ["unsorted"]);
  assert.equal((await inventory()).rows.length, 4);
  console.log("PASS stale shelf inserts roll back the batch, retry after reload deduplicates.");

  const retired = await second.evaluate(async () => {
    const db = window.db;
    const { id } = await db.addShelf("Retired");
    const piece = await db.addPiece(await window.input(id, "undo"));
    window.undo = { piece, blob: db.pieceBlob(piece.id) };
    await db.removePiece(piece.id);
    const joined = await window.input(id, "spread");
    joined.shelfId = "unsorted";
    window.spread = await db.addPiece(joined);
    return id;
  });
  await first.reload();
  await first.waitForFunction(() => !!window.db);
  await first.evaluate((id) => window.db.removeShelf(id), retired);
  await second.evaluate(async () => {
    await window.db.restorePieces([window.undo]);
    const { blob, ...piece } = window.spread.originals[0];
    await window.db.restorePieces([{ piece, blob }], [window.spread.id]);
  });
  await second.reload();
  await second.waitForFunction(() => !!window.db);
  const recovered = await second.evaluate(async () => {
    const { pages } = await window.db.readRawCabinet();
    const restored = pages.find((p) => p.title === "undo");
    const split = pages.find((p) => p.title === "spread");
    return [
      restored.shelfId,
      restored.originals[0].shelfId,
      split.shelfId,
      await restored.imageHistory[0].blob.text(),
      await split.pdfSource.blob.text(),
    ];
  });

  const backup = await first.evaluate(async () => {
    const db = window.db;
    await db.clearAllPieces();
    const defaults = { id: "unsorted", name: "Unsorted", createdAt: 0 };
    const legacy = { id: "v1:章/5", name: "Legacy", createdAt: 3 };
    const record = {
      ...(await window.input("retired", "archived")),
      id: "page:1",
      savedAt: 1,
      bytes: 8,
      order: 0,
    };
    for (const shelves of [[defaults], [defaults, legacy, legacy]]) {
      if (shelves.length > 1) record.shelfId = legacy.id;
      const message = await db.restoreEmptyCabinet(shelves, [record], "bad").then(
        () => "unexpected success",
        (error) => error.message,
      );
      if (!/malformed/i.test(message) || (await db.hasCabinetCommit("bad")))
        throw Error("Invalid restore was accepted");
    }
    await db.restoreEmptyCabinet([defaults, legacy], [record], "legacy");
    const { pages } = await db.readRawCabinet();
    return [
      pages[0].shelfId,
      pages[0].originals[0].shelfId,
      record.originals[0].shelfId,
      await pages[0].originals[0].pdfSource.blob.text(),
      await db.hasCabinetCommit("legacy"),
    ];
  });

  assert.deepEqual(recovered, ["unsorted", "unsorted", "unsorted", "undo", "source spread"]);
  assert.deepEqual(backup, ["v1:章/5", "unsorted", "retired", "source archived", true]);
  console.log(
    "PASS undo, split and legacy restore retain bytes without orphaning active or nested pages.",
  );
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}
