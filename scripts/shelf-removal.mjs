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
    window.inspect = async (id) => {
      const { createElement } = await import("react");
      const { createRoot } = await import("react-dom/client");
      const { Inspector } = await import("../src/components/cabinet/inspector");
      const { Toaster } = await import("sonner");
      function View() {
        const { pieces, shelves } = db.useCabinet();
        const piece = pieces.find((p) => p.id === id);
        return createElement(Inspector, { piece, shelves, onClose() {} });
      }
      const root = document.body.appendChild(document.createElement("div"));
      createRoot(root).render([createElement(View, { key: 1 }), createElement(Toaster, { key: 2 })]);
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
  await checkCoverRefresh(tab);
  await checkLegacyEdits(tab);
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

async function checkLegacyEdits(open) {
  // Closing the last page ends WebKit's persistent test session.
  const owner = await open();
  const previous = owner
    .context()
    .pages()
    .filter((page) => page !== owner);
  await Promise.all(previous.map((page) => page.close()));
  const { destination, tags, title } = await owner.evaluate(async () => {
    const db = window.db;
    const source = (await db.addShelf("Old scans")).id;
    const destination = (await db.addShelf("Plates")).id;
    const tags = Array.from({ length: 14 }, (_, index) => "historical label " + index);
    const title = "Frontispiece ".repeat(14);
    const connection = await new Promise((resolve, reject) => {
      const request = indexedDB.open("vitrine");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = connection.transaction("pieces", "readwrite");
    const store = tx.objectStore("pieces");
    for (const [id, shelfId, savedAt, order] of [
      ["moved", source, 1, 40],
      ["first", destination, 2, 30],
      ["orphan", "missing-shelf", 3],
    ]) {
      const blob = new Blob([id], { type: "image/png" });
      store.add({
        id,
        shelfId,
        savedAt,
        blob,
        bytes: blob.size,
        mime: blob.type,
        width: 1,
        height: 1,
        artist: "  credited  ",
        notes: "",
        host: "",
        title: id === "moved" ? title : id,
        sourcePage: "https://shelf.test/unnumbered",
        imageUrl: id,
        ...(order !== undefined && { order, tags }),
      });
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    connection.close();
    await db.refreshForImport();
    return { destination, tags, title };
  });
  const peer = await open();
  function ordering(tab) {
    return tab.evaluate(
      (shelf) =>
        window.db
          .getCabinetSnapshot()
          .pieces.filter((piece) => piece.shelfId === shelf)
          .sort((a, b) => a.order - b.order || a.savedAt - b.savedAt)
          .map(({ id, order }) => [id, order]),
      destination,
    );
  }
  await peer.evaluate((shelf) => window.db.movePieces(["moved"], shelf), destination);
  const afterMove = await ordering(peer);
  await owner.evaluate(() => window.db.updatePiece("moved", { notes: "  new note  " }));
  const afterEdit = await ordering(owner);
  const result = await owner.evaluate(async () => {
    const db = window.db;
    await db.updatePiece("orphan", { notes: "kept" });
    await db.tagPieces(["first"], "additional");
    const visible = db.getCabinetSnapshot().pieces.find((p) => p.id === "orphan");
    const { pages } = await db.readRawCabinet();
    const moved = pages.find((p) => p.id === "moved");
    const raw = pages.find((p) => p.id === "orphan");
    return {
      fullTagList: pages.find((p) => p.id === "first").tags,
      moved: [
        moved.title,
        moved.tags,
        moved.artist,
        moved.notes,
        moved.order,
        await moved.blob.text(),
      ],
      displayed: [visible.shelfId, visible.tags, Number.isInteger(visible.order)],
      stored: [raw.shelfId, "tags" in raw, "order" in raw, raw.notes, await raw.blob.text()],
    };
  });
  await owner.reload();
  await owner.waitForFunction(() => !!window.db);
  const cold = await ordering(owner);
  const repair = await owner.evaluate(async () => {
    const db = window.db;
    const view = () => db.getCabinetSnapshot().pieces.find((piece) => piece.id === "orphan");
    window.repairOrphan = async () => {
      const raw = (await db.readRawCabinet()).pages.find((piece) => piece.id === "orphan");
      const { sourceDigest } = await window.input(raw.shelfId, "orphan");
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const png = await new Promise((resolve) => canvas.toBlob(resolve));
      await db.replaceDamagedImage(raw, sourceDigest, new File([png], "replacement.png"));
      return view();
    };
    const shelf = (await window.repairOrphan()).shelfId;
    await db.refreshForImport();
    const undo = await db.undoImageReplacement(view()).then(
      () => true,
      () => false,
    );
    const stored = (await db.readRawCabinet()).pages.find((piece) => piece.id === "orphan");
    return [
      shelf,
      undo,
      view().shelfId,
      stored.shelfId,
      stored.imageRevision === undefined,
      undo && (await stored.blob.text()) === "orphan",
    ];
  });
  assert.deepEqual(cold, [
    ["first", 0],
    ["moved", 1],
  ]);
  assert.deepEqual(
    { afterMove, afterEdit, repair, ...result },
    {
      afterMove: cold,
      afterEdit: cold,
      repair: ["unsorted", true, "unsorted", "missing-shelf", true, true],
      fullTagList: tags,
      moved: [title, tags, "  credited  ", "new note", 40, "moved"],
      displayed: ["unsorted", [], true],
      stored: ["missing-shelf", false, false, "kept", "orphan"],
    },
  );
  // The fallback and an explicit move to Unsorted look identical. The
  // earlier repair guard must still notice that the stored shelf changed.
  await owner.evaluate(async () => {
    const repaired = await window.repairOrphan();
    window.textFor = (text) => ({
      digest: repaired.sourceDigest,
      source: "ocr",
      boxes: [{ text, x: 0, y: 0, w: 1, h: 1 }],
    });
    await window.db.savePageText(repaired, window.textFor("kept"));
    window.oldRepair = window.db.getCabinetSnapshot().pieces.find((p) => p.id === "orphan");
  });
  await peer.evaluate(() => window.db.movePieces(["orphan"], "unsorted"));
  await owner.evaluate(() => window.db.refreshForImport());
  await assert.rejects(
    owner.evaluate(() => window.db.undoImageReplacement(window.oldRepair)),
    /Page changed/,
  );
  await assert.rejects(
    owner.evaluate(() => window.db.savePageText(window.oldRepair, window.textFor("stale"))),
    /Page changed/,
  );
  assert.equal(
    await owner.evaluate(async () => {
      const { pages } = await window.db.readRawCabinet();
      return pages.find((p) => p.id === "orphan").pageText.boxes[0].text;
    }),
    "kept",
  );
  await checkInspector(owner, peer, tags);
  console.log(
    "PASS legacy metadata, raw fallback placement and unnumbered order survive peer moves and edits.",
  );
}

async function checkInspector(owner, peer, tags) {
  await owner.evaluate(() => window.inspect("moved"));
  const field = (name) => owner.getByRole("textbox", { name, exact: true });
  await field("Title").waitFor();
  await peer.evaluate(() => window.db.updatePiece("moved", { title: "Peer title" }));
  for (const name of ["Title", "Artist", "Tags"]) await field(name).press("Tab");
  const notes = field("Notes");
  await notes.fill("Reader note");
  await notes.press("Tab");
  await owner.waitForFunction(() =>
    window.db
      .getCabinetSnapshot()
      .pieces.some((piece) => piece.id === "moved" && piece.notes === "Reader note"),
  );
  const current = () =>
    owner.evaluate(async () => {
      const { pages } = await window.db.readRawCabinet();
      const { title, artist, tags, notes } = pages.find((piece) => piece.id === "moved");
      return { title, artist, tags, notes };
    });
  assert.deepEqual(await current(), {
    title: "Peer title",
    artist: "  credited  ",
    tags,
    notes: "Reader note",
  });
  for (const name of ["Artist", "Tags", "Title", "Notes"]) {
    await field(name).fill("");
    await field(name).press("Tab");
  }
  await owner.waitForFunction(() =>
    window.db
      .getCabinetSnapshot()
      .pieces.some(
        (p) =>
          p.id === "moved" && p.title === "Untitled" && !p.notes && !p.tags.length && !p.artist,
      ),
  );
  assert.deepEqual(await current(), { title: "Untitled", artist: "", tags: [], notes: "" });
  await notes.fill("Unsaved draft");
  await peer.evaluate(() => window.db.updatePiece("moved", { notes: "Peer note" }));
  await notes.press("Tab");
  await owner.getByText(/field changed in another tab/i).waitFor({ state: "attached" });
  assert.equal(await notes.inputValue(), "Unsaved draft");
  assert.equal((await current()).notes, "Peer note");
  console.log(
    "PASS Inspector ignores untouched fields, commits clears and keeps conflicting drafts.",
  );
}
