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
    import { clearWithQueue } from "../src/lib/import-coordinator";
    import { saveJobs, readImportArchive, replaceImportArchive } from "../src/lib/import-journal";
    import { WAITING_KEY } from "../src/lib/waiting-imports";
    window.stageImport = async () => {
      const url = "https://shelf.test/chapter";
      localStorage.setItem(WAITING_KEY, JSON.stringify([{url, from: "", to: ""}]));
      await saveJobs([{url, state: "pending"}]);
    };
    window.imports = async () => [JSON.parse(localStorage.getItem(WAITING_KEY)), await readImportArchive()];
    window.confirmClear = async () => {
      const cabinet = db.getCabinetSnapshot();
      const [waiting, { jobs }] = await window.imports();
      const reviewed = { waiting, jobs: JSON.stringify(jobs), revisions: new Map() };
      return clearWithQueue(reviewed, async () => {
        await db.clearAllPieces(cabinet);
        await replaceImportArchive({ jobs: [], quarantine: [] });
      });
    };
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
    if (url.protocol === "blob:" && url.origin === origin) return route.continue();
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
  // A local book may finish rendering after another tab renamed its
  // destination. Neither the stale ID nor a same-name replacement is safe.
  await first.evaluate((id) => window.db.renameShelf(id, "Peer shelf"), shelf);
  // The exclusive clear lock cannot detect changes committed before the
  // user confirmed in a different tab. Preserve the journal and queue too.
  await first.evaluate(() => window.stageImport());
  const pending = await first.evaluate(() => window.imports());
  async function refuseClear(tab) {
    const before = await inventory();
    await assert.rejects(tab.evaluate(() => window.confirmClear()), /cabinet changed.*reload/i);
    assert.deepEqual(await inventory(), before);
    assert.deepEqual(await tab.evaluate(() => window.imports()), pending);
  }
  await refuseClear(second);
  const renamed = await inventory();
  for (const name of ["Shared", "Peer shelf"]) {
    const message = await second.evaluate(async (name) => {
      const page = await window.input("unsorted", "incoming");
      delete page.originals;
      return window.db.saveLocalBook(name, [page]).then(
        () => "unexpected success",
        (error) => error.message,
      );
    }, name);
    assert.match(message, /shelf.*changed/i);
    assert.deepEqual(await inventory(), renamed);
  }
  await first.evaluate((id) => window.db.renameShelf(id, "Shared"), shelf);
  console.log("PASS peer rename blocked stale book placement and a duplicate destination shelf.");
  await second.evaluate((id) => window.db.removePiece(id), removed);
  await second.evaluate((id) => window.add(id, "new"), shelf);
  // Same shelf and page count, different page identity.
  await refuseClear(first);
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

  await second.reload();
  await second.waitForFunction(() => !!window.db);
  const next = await first.evaluate(async () => {
    const { id } = await window.db.addShelf("Busy");
    await window.add(id, "old");
    return id;
  });
  await refuseClear(second);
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

  await first.reload();
  await first.waitForFunction(() => !!window.db);
  await first.evaluate(() => window.confirmClear());
  assert.deepEqual(await inventory(), { shelves: ["Unsorted"], rows: [], issues: [] });
  assert.deepEqual(await first.evaluate(() => window.imports()), [[], { jobs: [], quarantine: [] }]);
  console.log("PASS stale clear preserved shelves, arrivals, replacements and imports until reload.");

  const backup = await first.evaluate(async () => {
    const db = window.db;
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
  await checkCoverRefresh(tab);
  await checkClearBatches(first, second);
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}

async function checkCoverRefresh(open) {
  const owner = await open();
  const id = await owner.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ff0000";
    ctx.fillRect(0, 0, 1, 1);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    const page = await window.db.addPiece({
      shelfId: "unsorted",
      title: "Preview",
      artist: "",
      notes: "",
      tags: [],
      sourcePage: "synthetic",
      imageUrl: "preview",
      host: "",
      width: 1,
      height: 1,
      blob,
      mime: blob.type,
    });
    return page.id;
  });
  const peer = await open();
  const preview = (refresh) =>
    owner.evaluate(
      async ({ id, refresh }) => {
        const db = window.db;
        if (refresh) await db.refreshForImport();
        const url = db.pieceObjectUrl(id);
        const img = new Image();
        img.src = url;
        await img.decode();
        const context = document.createElement("canvas").getContext("2d");
        context.drawImage(img, 0, 0);
        return [url, ...context.getImageData(0, 0, 1, 1).data];
      },
      { id, refresh },
    );
  const [initial, ...red] = await preview(false);
  assert.deepEqual(red, [255, 0, 0, 255]);
  await peer.evaluate(async (id) => {
    const db = window.db;
    const page = db.getCabinetSnapshot().pieces.find((p) => p.id === id);
    const bytes = await db.pieceBlob(id).arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join(
      "",
    );
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0000ff";
    ctx.fillRect(0, 0, 1, 1);
    const png = await new Promise((resolve) => canvas.toBlob(resolve));
    await db.replaceDamagedImage(page, hash, new File([png], "new.png"));
  }, id);
  // A repair preserves the page ID. A stale tab must still reload first.
  await assert.rejects(owner.evaluate(() => window.db.clearAllPieces()), /cabinet changed.*reload/i);
  const [replacement, ...blue] = await preview(true);
  assert.deepEqual(blue, [0, 0, 255, 255]);
  assert.notEqual(initial, replacement);
  await peer.evaluate(
    (id) =>
      window.db.undoImageReplacement(
        window.db.getCabinetSnapshot().pieces.find((p) => p.id === id),
      ),
    id,
  );
  assert.deepEqual((await preview(true)).slice(1), red);
  await peer.evaluate((id) => window.db.removePiece(id), id);
  assert.deepEqual(
    await owner.evaluate(async (id) => {
      const db = window.db;
      const url = db.pieceObjectUrl(id);
      await db.refreshForImport();
      return [
        db.pieceObjectUrl(id),
        await fetch(url).then(
          () => true,
          () => false,
        ),
      ];
    }, id),
    [null, false],
  );
  console.log(
    "PASS peer repair, Undo and removal refreshed pixels and released the old preview URL.",
  );
}

// Put the changed page past the first batch in IndexedDB key order. The
// metadata edit leaves the image digest, page ID and image revision intact.
async function checkClearBatches(owner, peer) {
  const last = await owner.evaluate(async () => {
    const db = window.db;
    await db.refreshForImport();
    await db.clearAllPieces();
    const page = await window.input("unsorted", "batch");
    delete page.originals;
    delete page.imageHistory;
    delete page.imageRevision;
    await db.addPiecesBatch(
      Array.from({ length: 33 }, (_, index) => ({ ...page, imageUrl: "page-" + index })),
    );
    return (await db.readRawCabinet()).pages.at(-1).id;
  });
  await peer.evaluate(async (id) => {
    await window.db.refreshForImport();
    await window.db.updatePiece(id, { notes: "Peer edit" });
  }, last);
  const { message, limits } = await owner.evaluate(async () => {
    const limits = [];
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      if (this.name === "pieces") limits.push(args[1]);
      return getAll.apply(this, args);
    };
    try {
      const message = await window.db.clearAllPieces().then(
        () => "unexpected clear",
        (error) => error.message,
      );
      return { message, limits };
    } finally {
      IDBObjectStore.prototype.getAll = getAll;
    }
  });
  assert.match(message, /cabinet changed.*reload/i);
  assert.ok(limits.length >= 2 && limits.every((n) => n > 0 && n <= 32));
  assert.deepEqual(await peer.evaluate(async () => {
    const { pages } = await window.db.readRawCabinet();
    return [pages.length, pages.at(-1).notes, await pages.at(-1).blob.text()];
  }), [33, "Peer edit", "batch"]);
  await owner.evaluate(async () => {
    await window.db.refreshForImport();
    await window.db.clearAllPieces();
  });
  assert.equal(await peer.evaluate(async () => (await window.db.readRawCabinet()).pages.length), 0);
  console.log("PASS bounded clear checks rejected same-ID image and late metadata changes.");
}
