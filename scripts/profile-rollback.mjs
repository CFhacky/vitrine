// VITRINE_BROWSER=chromium node scripts/profile-rollback.mjs <trusted-prior-v1-checkout>
// Append --restore-with-current to test recovery with the current decoder
// before writing fresh v1 stores with the prior build.
// Supply the prior collector's src/lib in its original layout. Both clients run
// on synthetic data using dependencies installed in the current checkout.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const origin = "https://profile-rollback.invalid/";
if (!process.argv[2]) throw Error("Supply the prior v1 checkout directory.");
const prior = resolve(process.argv[2]);
const restoreWithCurrent = process.argv.includes("--restore-with-current");

// Stage just the library modules beneath this checkout. Both builds resolve
// the same dependencies, with neither checkout's Vite plugins or environment.
async function bundle(source, current) {
  await mkdir(join(root, "artifacts"), { recursive: true });
  const dir = await mkdtemp(join(root, "artifacts", "profile-rollback-"));
  try {
    const lib = join(source, "src/lib");
    const target = join(dir, "src/lib");
    await mkdir(target, { recursive: true });
    for (const file of await readdir(lib, { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith(".ts") && !file.name.endsWith(".test.ts"))
        await copyFile(join(lib, file.name), join(target, file.name));
    }
    const entry = join(dir, "entry.ts");
    await writeFile(
      entry,
      `
      export {bootCabinet, getCabinetSnapshot, readRawCabinet, addPiecesBatch, updatePiece} from "@/lib/cabinet-store";
      export {readImportArchive, saveJobs} from "@/lib/import-journal";
      export {recoverInterruptedRestore, restoreCabinetCopy} from "@/lib/restore-recovery";
      export {encodeBackup, decodeBackup} from "@/lib/backup";
      ${current ? 'export {storageSession, UpgradeRequired, upgradeCopiedCabinet} from "@/lib/import-journal";' : ""}
    `,
    );
    const [{ output }] = await build({
      root: dir,
      configFile: false,
      publicDir: false,
      envFile: false,
      cacheDir: join(dir, "cache"),
      logLevel: "error",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      resolve: { alias: { "@": join(dir, "src").replaceAll("\\", "/") } },
      build: {
        write: false,
        lib: { entry: entry.replaceAll("\\", "/"), name: "api", formats: ["iife"] },
      },
    });
    return output.find((item) => item.type === "chunk").code;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const legacy = await bundle(prior, false);
const current = await bundle(root, true);
const browser = await launchFixtureBrowser();
const errors = [];
async function profile() {
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/*", (route) =>
    route.request().url() === origin
      ? route.fulfill({ body: "<!doctype html>", contentType: "text/html" })
      : route.abort(),
  );
  return context;
}
async function open(context, code) {
  const tab = await context.newPage();
  tab.on("pageerror", (error) => errors.push(error.message));
  await tab.goto(origin);
  await tab.addScriptTag({ content: code });
  return tab;
}
async function boot(context, code) {
  const tab = await open(context, code);
  await tab.evaluate(async () => {
    await window.api.recoverInterruptedRestore();
    await window.api.bootCabinet();
    if (window.api.getCabinetSnapshot().error) throw Error("Failed to open a compatible cabinet");
  });
  return tab;
}
const add = (page, n) =>
  page.evaluate(async (n) => {
    const canvas = document.createElement("canvas");
    canvas.width = 48;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = n === 1 ? "#985ece" : "#08b7c4";
    ctx.fillRect(0, 0, 48, 64);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const sourceDigest = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const url = "https://public.invalid/chapter-" + n;
    const imageUrl = url + "/page-1.png";
    const [piece] = await window.api.addPiecesBatch([
      {
        shelfId: "unsorted",
        title: "Synthetic " + n,
        artist: "",
        notes: "",
        tags: [],
        imageUrl,
        sourcePage: url,
        host: "public.invalid",
        mime: "image/png",
        sourceDigest,
        blob,
        width: 48,
        height: 64,
        order: n,
        ...(n === 2
          ? {
              pageText: {
                source: "ocr",
                digest: sourceDigest,
                boxes: [{ text: "two", x: 0, y: 0, w: 1, h: 1 }],
              },
            }
          : {}),
      },
    ]);
    await window.api.saveJobs([
      {
        url,
        shelfId: "unsorted",
        label: "Chapter " + n,
        expected: [imageUrl],
        missing: [],
        state: "complete",
        reason: "",
      },
    ]);
    if (n === 1) localStorage.setItem("vitrine-theme", "archive");
    return { id: piece.id, sourceDigest };
  }, n);

const inspect = (page) =>
  page.evaluate(async () => {
    const { pages, shelves, issues } = await window.api.readRawCabinet();
    const entries = await Promise.all(
      pages
        .sort((a, b) => a.order - b.order)
        .map(async ({ blob, ...page }) => {
          const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
          const hash = Array.from(new Uint8Array(digest), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("");
          if (hash !== page.sourceDigest) throw Error("Original bytes changed");
          // JSON archives omit optional properties whose values are undefined.
          return Object.fromEntries(
            Object.entries(page).filter(([, value]) => value !== undefined),
          );
        }),
    );
    return {
      entries,
      shelves,
      issues,
      journal: await window.api.readImportArchive(),
      theme: localStorage.getItem("vitrine-theme"),
    };
  });

async function versions(tab) {
  return tab.evaluate(async () => {
    const result = {};
    for (const name of ["vitrine", "vitrine-imports", "vitrine-restore"]) {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name);
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      result[name] = [db.version, ...db.objectStoreNames];
      db.close();
    }
    return result;
  });
}
const v1 = {
  vitrine: [1, "pieces", "shelves"],
  "vitrine-imports": [1, "jobs", "quarantine"],
  "vitrine-restore": [1, "plans"],
};

const v2 = { ...v1, vitrine: [2, "pieces", "revision-text-v2", "shelves"] };

async function upgradeCopy(context) {
  const prompt = await open(context, current);
  await prompt.evaluate(async () => {
    const api = window.api;
    await api.recoverInterruptedRestore();
    await api.bootCabinet();
    if (!(api.storageSession.reason instanceof api.UpgradeRequired))
      throw Error("Expected explicit upgrade request");
  });
  assert.deepEqual(await versions(prompt), v1);
  await prompt.evaluate(() => window.api.upgradeCopiedCabinet());
  assert.deepEqual(await versions(prompt), v2);
  await assert.rejects(prompt.evaluate(() => window.api.readRawCabinet()));
  await prompt.close();
  await rejectUpgrade(context, v2.vitrine, [legacy]);
  return boot(context, current);
}

async function rejectUpgrade(context, expected, builds = [legacy, current]) {
  for (const code of builds) {
    const page = await open(context, code);
    const outcome = await page.evaluate(async () => {
      await window.api.bootCabinet();
      const snapshot = window.api.getCabinetSnapshot();
      const rejected = await window.api.readRawCabinet().then(
        () => false,
        () => true,
      );
      return [!!snapshot.error, snapshot.pieces.length, rejected];
    });
    assert.deepEqual(outcome, [true, 0, true]);
    assert.deepEqual((await versions(page)).vitrine, expected);
    await page.close();
  }
}

// Firefox can omit the blocked event when one client closes during
// versionchange. Wait for the current session to retire before closing
// the old tab, then require the actual upgrade to complete.
async function trialUpgrade(context, old, tab) {
  await tab.evaluate(() => {
    const req = indexedDB.open("vitrine", 3);
    req.onblocked = () => {
      window.blocked = true;
    };
    req.onupgradeneeded = () => req.result.createObjectStore("trial");
    req.onsuccess = () => {
      req.result.close();
      window.upgraded = true;
    };
    req.onerror = () => {
      window.failed = true;
    };
  });
  await tab.waitForFunction(
    () => window.api.storageSession.aborted || window.upgraded || window.failed,
  );
  assert.equal(await tab.evaluate(() => window.api.storageSession.aborted), true);
  const blocked = await tab.evaluate(() => !!window.blocked);
  await old.close();
  await tab.waitForFunction(() => window.upgraded || window.failed);
  assert.equal(await tab.evaluate(() => window.upgraded), true);
  await tab.close();
  await rejectUpgrade(context, [3, "pieces", "revision-text-v2", "shelves", "trial"]);
  const admin = await context.newPage();
  await admin.goto(origin);
  await admin.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("vitrine", 4);
        req.onupgradeneeded = () => req.result.deleteObjectStore("trial");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
      }),
  );
  await admin.close();
  await rejectUpgrade(context, [4, "pieces", "revision-text-v2", "shelves"]);
  console.log(
    "PASS both clients refused v3 and v4 even after trial store removal.",
    blocked
      ? "Observed a blocked upgrade."
      : "No blocked event observed before closing the prior tab.",
  );
}

try {
  const source = await profile();
  let old = await boot(source, legacy);
  const first = await add(old, 1);
  const before = await inspect(old);
  assert.deepEqual(before.issues, []);
  assert.equal(before.entries[0].id, first.id);
  assert.equal(before.entries[0].sourceDigest, first.sourceDigest);
  await old.close();

  const tab = await upgradeCopy(source);
  assert.deepEqual(await inspect(tab), before);
  const second = await add(tab, 2);
  const both = await inspect(tab);
  assert.equal(both.entries[1].id, second.id);
  assert.equal(both.entries[1].sourceDigest, second.sourceDigest);
  assert.equal(both.entries[1].pageText.boxes[0].text, "two");
  assert.deepEqual(
    both.journal.jobs.map((job) => job.state),
    ["complete", "complete"],
  );
  assert.deepEqual(both.issues, []);
  assert.equal(both.theme, "archive");
  assert.deepEqual(await versions(tab), v2);
  console.log(
    "PASS explicit upgrade retained v1 records, v2 added OCR, v1 refused the upgraded copy.",
  );

  const archive = await tab.evaluate(async () => {
    const { pages, shelves } = await window.api.readRawCabinet();
    const journal = await window.api.readImportArchive();
    const preferences = { "vitrine-theme": localStorage.getItem("vitrine-theme") };
    const full = await window.api.encodeBackup({ pages, shelves, journal, preferences });
    await window.api.decodeBackup(full);
    return [...new Uint8Array(await full.arrayBuffer())];
  });
  await trialUpgrade(source, await boot(source, current), tab);
  await source.close();

  const fresh = await profile();
  // A rollback creates new v1 storage. The current writer always creates
  // v2, so run the selected decoder and pass the resulting copy to v1.
  const restore = await open(fresh, restoreWithCurrent ? current : legacy);
  await restore.evaluate(async (bytes) => {
    window.copy = await window.api.decodeBackup(new Blob([new Uint8Array(bytes)]));
  }, archive);
  if (restoreWithCurrent) await restore.addScriptTag({ content: legacy });
  await restore.evaluate(() => window.api.restoreCabinetCopy(window.copy, ["vitrine-theme"]));
  await restore.close();
  old = await boot(fresh, legacy);
  assert.deepEqual(await inspect(old), both);
  assert.deepEqual(await versions(old), v1);
  await old.evaluate((id) => window.api.updatePiece(id, { notes: "legacy edit" }), second.id);
  both.entries[1].notes = "legacy edit";
  assert.deepEqual(await inspect(old), both);
  await old.close();
  const reopened = await upgradeCopy(fresh);
  assert.deepEqual(await inspect(reopened), both);
  await fresh.close();
  console.log(
    `PASS ${restoreWithCurrent ? "current" : "prior"} decoder, v1 restore, legacy edit and explicit re-upgrade preserved both originals, OCR, journal and theme.`,
  );

  // A different v2 layout must still fail, even though v2 is now supported.
  const trial = await profile();
  const seed = await boot(trial, legacy);
  await add(seed, 1);
  await seed.close();
  const admin = await trial.newPage();
  await admin.goto(origin);
  await admin.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("vitrine", 2);
        req.onupgradeneeded = () => req.result.createObjectStore("trial");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
      }),
  );
  await admin.close();
  await rejectUpgrade(trial, [2, "pieces", "shelves", "trial"]);
  await trial.close();
  assert.deepEqual(errors, []);
  console.log("PASS both clients refused the unrelated v2 trial schema.");
} finally {
  await browser.close();
}
