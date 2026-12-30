// Synthetic v1 archive produced by the collector preview at 88e9b3d. Rebuild
// its exact bytes independently so the current writer cannot hide a regression.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const key = "s\nexample.org|/comic/ash|12.10";
const preferences = {
  "vitrine-progress": JSON.stringify({
    seen: ["p"],
    page: { [key]: "p" },
    history: ["p"],
    fit: "width",
    rtl: false,
    bookmarks: ["p"],
    exported: [key],
  }),
  "vitrine-covers": '{"s":"p"}',
  "vitrine-theme": "midnight",
  "vitrine-blocked-hashes": '["abcdef1234567890"]',
  "vitrine-reader:unsorted": null,
  "vitrine-reader:s": '{"mode":"spread","rtl":false}',
};
function archive(variant) {
  const data = {
    pages: [
      {
        id: "p",
        shelfId: "s",
        title: "Page 1",
        artist: "",
        notes: "",
        tags: [],
        sourcePage: "https://example.org/comic/ash-chapter-12.10/",
        imageUrl: "https://example.org/page.png",
        host: "example.org",
        savedAt: 3,
        width: 1,
        height: 1,
        mime: "image/png",
        bytes: 68,
        order: 1,
        blob: { imagePart: 0 },
      },
    ],
    shelves: [
      { id: "unsorted", name: "Unsorted", createdAt: 0 },
      { id: "s", name: "Ash", createdAt: 1 },
    ],
    journal: { jobs: [], quarantine: [] },
    preferences,
  };
  if (variant) variant(data);
  // Match the v1 writer for derived multi-page cases. Each image
  // occurrence gets its own part, even when all PNG bytes are identical.
  const images = [];
  const json = JSON.stringify(data, (_, value) => {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, "imagePart")) return value;
    const imagePart = images.length;
    images.push({ size: png.length, type: "image/png", hash: hash(png) });
    return { imagePart };
  });
  const manifest = Buffer.from(
    JSON.stringify({
      format: "vitrine-1",
      images,
      json,
    }),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32BE(manifest.length);
  const file = Buffer.concat([size, Buffer.from(hash(manifest)), manifest, ...images.map(() => png)]);
  if (!variant)
    assert.equal(hash(file), "1c557f3c28a661aae1a35ea631a599609e1a3cc08cf07cff4c40dff6fafb50b8");
  return file;
}

async function restore(open, file) {
  const owner = await open();
  await owner.evaluate(async (bytes) => {
    const api = window.vitrine;
    const copy = await api.decodeBackup(new Blob([new Uint8Array(bytes)]));
    api.validateBackupPreferences(copy.preferences);
    await api.restoreCabinetCopy(copy, [
      ...Object.keys(copy.preferences),
      "vitrine-waiting-v1",
      "vitrine-studio-v1",
      "vitrine-notebook-v1",
      "vitrine-series-meta-v1",
    ]);
  }, Array.from(file));
  await owner.close();
  return open();
}

export async function restoreLegacy(open, root) {
  const owner = await open();
  const original = join(root, "88e9b3d.vitrine");
  await writeFile(original, archive());
  await owner.evaluate(() => {
    const picker = document.createElement("input");
    picker.type = "file";
    document.body.appendChild(picker);
  });
  const picker = owner.locator("input[type=file]");
  await picker.setInputFiles(original);
  // This archive predates notebooks. An empty cabinet can still have
  // notes referring to removed pages, plus settings from a previous import.
  const note = {
    id: "removed-page",
    series: "Earlier edition",
    chapter: "12.10",
    page: 3,
    text: "Keep this observation.",
    tags: ["archive"],
    changed: "2026-12-30T00:00:00Z",
  };
  await picker.evaluate(async (input, note) => {
    localStorage.setItem("vitrine-notebook-v1", JSON.stringify([note]));
    localStorage.setItem("vitrine-reader:unsorted", '{"mode":"scroll"}');
    localStorage.setItem("vitrine-theme", "mono");
    localStorage.setItem("vitrine-progress", '{"seen":["removed-page"]}');
    const api = window.vitrine;
    window.copy = await api.decodeBackup(input.files[0], undefined, {
      signal: new AbortController().signal,
    });
    api.validateBackupPreferences(window.copy.preferences);
  }, note);
  // Make sure the browser no longer has access to the same file before
  // restoring. This writer predates per-page digests and notebook records.
  await rename(original, original + ".away");
  const failure = await picker.evaluate(async (input) => {
    try {
      await window.vitrine.decodeBackup(input.files[0], undefined, {
        signal: new AbortController().signal,
      });
      return "still readable";
    } catch (error) {
      return error.name;
    }
  });
  assert.match(failure, /^(NotReadableError|NotFoundError)$/);
  await picker.setInputFiles([]);
  const peer = await open();
  const edited = {
    ...note,
    text: "Edited after preflight.\nStill here.",
    changed: "2026-12-30T01:00:00Z",
  };
  const notebook = JSON.stringify([edited], null, 2);
  await peer.evaluate((raw) => localStorage.setItem("vitrine-notebook-v1", raw), notebook);
  await peer.close();
  await owner.evaluate(async () => {
    await window.vitrine.restoreCabinetCopy(window.copy, [
      ...Object.keys(window.copy.preferences),
      "vitrine-waiting-v1",
      "vitrine-studio-v1",
      "vitrine-notebook-v1",
      "vitrine-series-meta-v1",
    ]);
  });
  await owner.close();
  const tab = await open();
  const actual = await tab.evaluate(async () => {
    const api = window.vitrine;
    const { pages, shelves, issues } = await api.readRawCabinet();
    const progress = api.readProgress();
    const library = api.buildLibrary(pages, shelves, new Set(progress.seen), "unsorted");
    const chapter = library[0].chapters[0];
    const image = await createImageBitmap(pages[0].blob);
    image.close();
    return {
      issues,
      id: pages[0].id,
      key: chapter.key,
      resume: progress.page[chapter.key],
      bytes: Array.from(new Uint8Array(await pages[0].blob.arrayBuffer())),
      hasSourceDigest: pages[0].sourceDigest !== undefined,
      notes: api.readNotes(localStorage),
      preferences: Object.fromEntries(Object.entries(localStorage)),
    };
  });
  assert.deepEqual(actual, {
    issues: [],
    id: "p",
    key,
    resume: "p",
    bytes: Array.from(png),
    hasSourceDigest: false,
    notes: [edited],
    preferences: {
      ...Object.fromEntries(Object.entries(preferences).filter(([, value]) => value !== null)),
      "vitrine-notebook-v1": notebook,
    },
  });
  console.log(
    "PASS omitted notebook retained a concurrent edit, explicit null reset reader settings and present preferences replaced stale values.",
  );
  console.log(
    "PASS 88e9b3d archive renamed after verification, original PNG, decimal chapter resume, bookmarks, covers and legacy preferences.",
  );
}

// Synthetic variant, not historical bytes. Reuse the original PNG part in
// two differently linked editions, with both legacy and anchored references.
export async function restoreEditions(open) {
  const otherKey = key.replace("s\n", "alt\n");
  const printed = { key, label: "Chapter 12.10" };
  const stale = { ...printed, label: "Chapter 12.1" };
  const wrongEdition = { ...printed, referenceVersion: 2, anchor: "alt1" };
  const converging = { ...printed, key: "retired", referenceVersion: 2, anchor: "p2" };
  const cases = [[printed], [stale], [wrongEdition], [printed, converging]];
  const arcs = cases.map((chapters, index) => ({
    id: String(index),
    name: "Arc " + index,
    chapters,
  }));
  const studio = cases.map((items, index) => ({
    id: String(index),
    title: "Vol " + index,
    shelfId: "s",
    items,
  }));
  studio[0].items = [{ ...printed, pageOrder: ["p2", "p"], rotations: [["p", 90]] }];
  const metadata = {
    alternateTitle: "",
    author: "",
    artist: "",
    tags: [],
    status: "",
    notes: "",
    arcs: [],
  };
  const prefs = {
    "vitrine-progress": JSON.stringify({
      seen: ["p", "p2"],
      page: { [key]: "p2", [otherKey]: "alt1" },
    }),
    "vitrine-series-meta-v1": JSON.stringify({
      s: { ...metadata, arcs },
      alt: { ...metadata, editionOf: "s", edition: "Reprint" },
    }),
    "vitrine-studio-v1": JSON.stringify(studio),
  };
  const file = archive((data) => {
    const [page] = data.pages;
    data.shelves.push({ id: "alt", name: "Ash reprint", createdAt: 2 });
    data.pages.push(
      { ...page, id: "p2", imageUrl: "https://example.org/page2.png", title: "Page 2", order: 2 },
      { ...page, id: "alt1", imageUrl: "https://example.org/reprint.png", shelfId: "alt" },
      {
        ...page,
        id: "short",
        imageUrl: "https://example.org/short.png",
        sourcePage: page.sourcePage.replace("12.10", "12.1"),
        order: 3,
      },
    );
    data.preferences = prefs;
  });
  const tab = await restore(open, file);
  const actual = await tab.evaluate(async () => {
    const api = window.vitrine;
    const { pages, shelves, issues } = await api.readRawCabinet();
    const progress = api.readProgress();
    const library = api.buildLibrary(pages, shelves, new Set(progress.seen), "unsorted");
    const records = api.decodeSeriesRecords(localStorage.getItem("vitrine-series-meta-v1"));
    const { primary, families } = api.editionIndex(library, records);
    const [series] = primary;
    const arcs = records.s.arcs.map((arc) => api.arcChapters(arc, series));
    const volumes = api
      .readVolumes(localStorage.getItem("vitrine-studio-v1"))
      .map((v) => api.resolveVolume(v, series));
    const [chapter] = volumes[0].chapters;
    return {
      issues,
      primary: primary.map((s) => s.shelfId),
      editions: families
        .get("s")
        .map((s) => s.shelfId)
        .sort(),
      unresolved: [
        arcs.slice(1).map((arc) => arc.updated),
        volumes.slice(1).map((v) => v.updated.items),
      ],
      chapters: library
        .flatMap((book) =>
          book.chapters.map((ch) => [ch.key, ch.unread, progress.page[ch.key] ?? null]),
        )
        .sort(),
      arcs: arcs.map((a) => [a.available.length, a.missing.length, a.changes]),
      volumes: volumes.map((v) => [v.chapters.length, v.missing, v.changes]),
      arcUpgrade: arcs[0].updated[0],
      volumeUpgrade: volumes[0].updated.items[0],
      order: chapter.pieces.map((p) => p.id),
      rotation: chapter.rotations.get("p"),
      preferences: Object.fromEntries(Object.entries(localStorage)),
    };
  });
  const upgrade = { ...printed, referenceVersion: 2, anchor: "p" };
  const decisions = [
    [1, 0, 1],
    [0, 1, 0],
    [0, 1, 0],
    [0, 2, 0],
  ];
  assert.deepEqual(actual, {
    issues: [],
    primary: ["s"],
    editions: ["alt", "s"],
    unresolved: [cases.slice(1), cases.slice(1)],
    chapters: [
      [key, 0, "p2"],
      [otherKey, 1, "alt1"],
      [key.slice(0, -1), 1, null],
    ].sort(),
    arcs: decisions,
    volumes: decisions,
    arcUpgrade: upgrade,
    volumeUpgrade: { ...studio[0].items[0], ...upgrade },
    order: ["p2", "p"],
    rotation: 90,
    preferences: prefs,
  });
  console.log(
    "PASS linked edition resume, decimal chapters, Studio edits and unresolved mismatched, foreign or converging references without rewriting preferences.",
  );
}

// A synthetic v1 page from before tags and order. The view must keep its
// defaults after reads from IndexedDB, without a migration write on startup.
export async function restoreSparsePage(open) {
  const tab = await open();
  for (const fields of [{ tags: null }, { tags: [false] }, { order: "2" }]) {
    const file = archive(({ pages }) => Object.assign(pages[0], fields));
    await assert.rejects(
      tab.evaluate(
        (bytes) => window.vitrine.decodeBackup(new Blob([new Uint8Array(bytes)])),
        Array.from(file),
      ),
      /Invalid Vitrine backup shelf or page metadata/,
    );
  }
  const file = archive(({ pages }) => {
    const [page] = pages;
    delete page.tags;
    delete page.order;
    pages[0] = { ...page, id: "joined", originals: [page] };
  });
  const rolledBack = await tab.evaluate(async (bytes) => {
    const api = window.vitrine;
    const copy = await api.decodeBackup(new Blob([new Uint8Array(bytes)]));
    // Fail the cabinet write after preferences have changed.
    let interrupted = false;
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      const req = add.apply(this, args);
      if (this.name === "pieces")
        req.addEventListener("success", () => {
          interrupted = localStorage.getItem("vitrine-theme") === "midnight";
          this.transaction.abort();
        });
      return req;
    };
    let failed = false;
    try {
      await api.restoreCabinetCopy(copy, Object.keys(copy.preferences));
    } catch {
      failed = true;
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    const raw = await api.readRawCabinet();
    return [
      failed && interrupted,
      await api.recoverInterruptedRestore(),
      raw.pages.length,
      raw.shelves.map((s) => s.id),
      localStorage.length,
    ];
  }, Array.from(file));
  assert.deepEqual(rolledBack, [true, "none", 0, ["unsorted"], 0]);
  await tab.close();
  const restored = await restore(open, file);
  const stages = await restored.evaluate(async (hash) => {
    const api = window.vitrine;
    await api.bootCabinet();
    const view = () => api.getCabinetSnapshot().pieces[0];
    const check = () => [view().id, view().tags, view().order];
    const { blob: source, ...original } = view().originals[0];
    await api.restorePieces([await api.captureOriginal(original, source)], [view().id]);
    const rows = [check()];
    await api.changePageLink(view(), "retired", false);
    rows.push(check());
    await api.changePageLink(view(), "retired", true);
    rows.push(check());
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 1;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    await api.replaceDamagedImage(view(), hash, new File([blob], "new.png"));
    rows.push(check());
    await api.undoImageReplacement(view());
    rows.push(check());
    return rows;
  }, hash(png));
  assert.deepEqual(
    stages,
    Array.from({ length: 5 }, () => ["p", [], 0]),
  );
  await restored.close();
  const fresh = await open();
  assert.deepEqual(
    await fresh.evaluate(async () => {
      const api = window.vitrine;
      await api.bootCabinet();
      const {
        pages: [row],
        issues,
      } = await api.readRawCabinet();
      return [
        issues,
        Object.hasOwn(row, "tags"),
        Object.hasOwn(row, "order"),
        api.getCabinetSnapshot().pieces[0].tags.join(" "),
        Array.from(new Uint8Array(await row.blob.arrayBuffer())),
      ];
    }),
    [[], false, false, "", Array.from(png)],
  );
  console.log(
    "PASS malformed metadata refused, aborted v1 restore rolled back, retry retained tag and order defaults through split, relink, repair, Undo and reload.",
  );
}

// A one-page desktop handoff is a patch to reading progress. The next
// incremental backup must instead be a complete snapshot of the browser.
export async function restorePosition(open) {
  const marker = "vitrine-transfer-position-v1";
  const progress = "vitrine-progress";
  const file = archive((copy) => {
    copy.preferences = {
      [marker]: JSON.stringify({ seen: ["p"], history: ["p"], page: { [key]: "p" } }),
    };
  });
  const prior = {
    seen: ["retired"],
    page: { earlier: "retired" },
    history: ["retired"],
    rtl: false,
    fit: "height",
    bookmarks: ["retired"],
    readLater: [{ anchor: "retired", shelf: "s", series: "Ash", chapter: "11" }],
  };
  const before = {
    [progress]: JSON.stringify(prior, null, 2),
    "vitrine-notebook-v1": JSON.stringify(
      [
        {
          id: "retired",
          series: "Ash",
          chapter: "11",
          page: 1,
          text: "Keep this.",
          tags: [],
          changed: "2026-12-30",
        },
      ],
      null,
      2,
    ),
    "vitrine-reader:s": '{"mode":"spread"}',
    "vitrine-theme": "mono",
  };
  const owner = await open();
  const result = await owner.evaluate(
    async ({ bytes, before, progress, marker }) => {
      const api = window.vitrine;
      const full = new Blob([new Uint8Array(bytes)]);
      const copy = await api.decodeBackup(full);
      const keys = [...api.backupKeys, "vitrine-reader:s"];
      const restore = () => api.restoreCabinetCopy(copy, keys);
      const snapshot = () => Object.fromEntries(Object.entries(localStorage));
      for (const [key, value] of Object.entries(before)) localStorage.setItem(key, value);
      const add = IDBObjectStore.prototype.add;
      let interrupted = false;
      IDBObjectStore.prototype.add = function (...args) {
        const req = add.apply(this, args);
        if (this.name === "pieces")
          req.addEventListener("success", () => {
            interrupted = JSON.parse(localStorage.getItem(progress)).history[0] === "p";
            this.transaction.abort();
          });
        return req;
      };
      let failed = false;
      try {
        await restore();
      } catch {
        failed = true;
      } finally {
        IDBObjectStore.prototype.add = add;
      }
      const rollback = [
        interrupted,
        failed,
        await api.recoverInterruptedRestore(),
        (await api.readRawCabinet()).pages.length,
        snapshot(),
      ];
      await restore();
      const { library, journal, preferences } = await api.captureWithPreferences(
        api.readRawCabinet,
        { keys: api.backupKeys, storage: localStorage },
      );
      const delta = await api.encodeBackup(
        { pages: library.pages, shelves: library.shelves, journal, preferences },
        full,
      );
      const index = new DataView(await delta.slice(0, 4).arrayBuffer()).getUint32(0);
      const saved = snapshot();
      const stop = new AbortController();
      const cancelled = await api
        .decodeBackup(delta, full, {
          signal: stop.signal,
          onProgress: ({ phase, completed }) => {
            if (phase === "verify" && completed) stop.abort();
          },
        })
        .then(
          () => false,
          (error) => error.name === "AbortError",
        );
      const restored = await api.decodeBackup(delta, full);
      if (Object.hasOwn(restored.preferences, marker))
        throw Error("Transfer key leaked into incremental backup");
      // Restore into a second empty cabinet in this disposable profile.
      await api.refreshForImport();
      await api.clearAllPieces();
      localStorage.clear();
      await api.restoreCabinetCopy(restored, keys);
      return { rollback, saved, cancelled, payload: delta.size - 68 - index };
    },
    { bytes: Array.from(file), before, progress, marker },
  );
  assert.deepEqual(result.rollback, [true, true, "none", 0, before]);
  assert.equal(result.cancelled, true);
  assert.equal(result.payload, 0);
  assert.deepEqual(result.saved, {
    ...before,
    [progress]: JSON.stringify({
      ...prior,
      seen: ["retired", "p"],
      page: { earlier: "retired", [key]: "p" },
      history: ["p", "retired"],
    }),
  });
  await owner.close();
  const reopened = await open();
  assert.deepEqual(
    await reopened.evaluate(async () => {
      const { pages } = await window.vitrine.readRawCabinet();
      return [
        Object.fromEntries(Object.entries(localStorage)),
        pages[0].id,
        Array.from(new Uint8Array(await pages[0].blob.arrayBuffer())),
      ];
    }),
    [result.saved, "p", Array.from(png)],
  );
  console.log(
    "PASS desktop position rollback, retained notebook and settings, cancelled verification, incremental restore and exact page bytes.",
  );
}
