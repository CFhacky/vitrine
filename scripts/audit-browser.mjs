// Run from the repository root after npm ci: node scripts/audit-browser.mjs
// Set VITRINE_BROWSER to chromium, webkit or firefox for a bundled browser.
// Add --backup-focus for just the two-page keyboard and reflow regression.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDialogWrap } from "./dialog-wrap.mjs";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".audit-test-"));
const origin = "https://vitrine.test";
let browser;
async function run() {
  const stopOnly = process.argv.includes("--verification-stop");
  const focusOnly = stopOnly || process.argv.includes("--backup-focus");
  await writeFile(
    join(dir, "library.css"),
    '@import "../src/styles.css"; @source "../src";',
  );
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./entry.tsx"></script>',
  );
  await writeFile(
    join(dir, "entry.tsx"),
    `
    import "../src/styles.css";
    import {createRoot} from "react-dom/client";
    import {CabinetApp} from "../src/components/cabinet/app";
    import {updatePiece, movePieces, tagPieces, addPiece, removePiece} from "../src/lib/cabinet-store";
    import {saveJobs} from "../src/lib/import-journal";
    window.testEdits={saveJobs, updatePiece, movePieces, tagPieces, addPiece, removePiece};
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async ({signal}) => {
      if (!window.holdImport) throw new Error("Offline library test");
      window.pendingImport = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    };
  `,
  );
  await build({
    root,
    build: {
      outDir: join(dir, "dist"),
      rollupOptions: { input: join(dir, "index.html") },
    },
    logLevel: "error",
    configFile: false,
    plugins: [tailwind(), react()],
    resolve: {
      alias: {
        "@/lib/gather.functions": join(dir, "source.ts"),
        "@": join(root, "src"),
      },
    },
  });
  browser = await launchFixtureBrowser();
  const errors = [];
  async function freshCabinet(context) {
    context ??= await browser.newContext({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(
          url.pathname === "/" ||
          /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)
        )
      )
        return route.abort();
      return route.fulfill({
        path: join(
          dir,
          "dist",
          url.pathname === "/"
            ? join(basename(dir), "index.html")
            : url.pathname,
        ),
      });
    });
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  if (!focusOnly) {
    const { checkStorageGate } = await import("./storage-gate.mjs");
    await checkStorageGate(freshCabinet);
    assert.deepEqual(errors, []);
    if (process.argv.includes("--storage-gate")) return;
  }
  const p = await freshCabinet();
  await p.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 240;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");

      const rows = [];
      for (let j = 1; j <= 2; j++) {
        ctx.fillStyle = j === 1 ? "#558" : "#688";
        ctx.fillRect(0, 0, 240, 360);
        ctx.fillStyle = "white";
        ctx.font = "16px serif";
        ctx.fillText("Page " + j, 20, 55);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve));
        const hash = BufferlessHex(
          await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
        );
        function BufferlessHex(bytes) {
          return Array.from(new Uint8Array(bytes), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("");
        }
        rows.push({
          id: "test-page-" + j,
          shelfId: "s1",
          title: "Chapter 1 image " + j,
          artist: "",
          notes: "",
          tags: [],
          sourcePage: "https://example.org/comic/test-chapter-1/",
          imageUrl: "https://example.org/1/" + j + ".png",
          host: "example.org",
          width: 240,
          height: 360,
          mime: "image/png",
          bytes: blob.size,
          blob,
          sourceDigest: j === 1 ? "0".repeat(64) : hash,
          order: j - 1,
          savedAt: 100 + j,
        });
      }
      const tx = db.transaction(["shelves", "pieces"], "readwrite");
      tx.objectStore("shelves").put({
        id: "s1",
        name: "Ash & Iron",
        createdAt: 1,
      });
      for (const row of rows) tx.objectStore("pieces").put(row);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  });

  const snapshot = (page = p) =>
    page.evaluate(async () => {
      const request = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await request(indexedDB.open("vitrine"));
      try {
        const records = await request(
          db.transaction("pieces").objectStore("pieces").getAll(),
        );
        return await Promise.all(
          records.map(async ({ blob, ...record }) => ({
            ...record,
            historyBytes: await Promise.all((record.imageHistory ?? []).map(async (item) =>
              item.blob ? Array.from(new Uint8Array(await item.blob.arrayBuffer())) : [],
            )),
            blobType: blob.type,
            content: Array.from(new Uint8Array(await blob.arrayBuffer())),
          })),
        );
      } finally {
        db.close();
      }
    });
  const before = await snapshot();
  assert.equal(before.length, 2);
  assert.equal(before[0].sourceDigest, "0".repeat(64));
  assert.notEqual(before[1].sourceDigest, before[0].sourceDigest);
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  if (focusOnly) {
    await p.setViewportSize({ width: 320, height: 240 });
    await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  }
  await button(p, "Cabinet backup").press("Enter");
  const dialog = p.getByRole("dialog");
  const focusedInDialog = async (target) => {
    assert(await target.evaluate((el) => {
      const dialog = el.closest('[role="dialog"]');
      const box = dialog.getBoundingClientRect();
      const padding = parseFloat(getComputedStyle(dialog).scrollPaddingTop);
      const rect = el.getBoundingClientRect();
      // Long results start at the top of the scrollable dialog. Controls
      // and short results must still fit in full.
      const visibleHeight = el.matches('[role="status"]')
        ? Math.min(rect.height, box.height - 2 * padding)
        : rect.height;
      return el === document.activeElement &&
        rect.top >= box.top - 1 && rect.top + visibleHeight <= box.bottom + 1 &&
        el.scrollHeight <= el.clientHeight + 1;
    }), String(target));
  };
  if (focusOnly) {
    // Deliberately hold the final real decode. Both images fit below the old
    // ten-page progress threshold. Stopping must discard partial findings.
    await p.evaluate(() => {
      const decode = window.createImageBitmap;
      let count = 0;
      window.createImageBitmap = async (...args) => {
        const image = await decode.call(window, ...args);
        if (++count === 2) {
          window.createImageBitmap = decode;
          window.lastDecode = image;
          await new Promise((resolve) => { window.releaseLastDecode = resolve; });
        }
        return image;
      };
    });
    await button(p, "Verify cabinet").press("Enter");
    await p.waitForFunction(() => !!window.releaseLastDecode);
    const stop = button(p, "Stop verification");
    assert.ok(await stop.isVisible(), "Stop must be available in small cabinets");
    await focusedInDialog(stop);
    await p.keyboard.press("Enter");
    const result = dialog.getByRole("status");
    await result.filter({ hasText: "Verification cancelled" }).waitFor();
    await focusedInDialog(result);
    assert.equal(await p.getByLabel("Choose a local replacement").count(), 0);
    // Retry while the old decode is still pending. Its late completion
    // must release its bitmap without reviving results after re-entry.
    await button(p, "Verify cabinet").press("Enter");
    await result.filter({ hasText: "Checked 2 pages" }).waitFor();
    await focusedInDialog(result);
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await button(p, "Cabinet backup").press("Enter");
    await dialog.waitFor();
    await p.evaluate(() => window.releaseLastDecode());
    await p.waitForFunction(() => window.lastDecode.width === 0 && window.lastDecode.height === 0);
    await p.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    ));
    assert.equal(await result.textContent(), "");
    assert.equal(await p.getByLabel("Choose a local replacement").count(), 0);
    assert.deepEqual(await snapshot(), before);
  }
  await button(p, "Verify cabinet").press("Enter");
  await dialog
    .getByRole("status")
    .filter({ hasText: "Checked 2 pages" })
    .waitFor();
  await focusedInDialog(dialog.getByRole("status"));
  if (stopOnly) {
    assert.equal(await p.getByLabel("Choose a local replacement").count(), 1);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(errors, []);
    console.log("PASS keyboard Stop and retry before the final decode returned, late bitmap closed at 200% text.");
    return;
  }
  const descriptionOf = target => target.evaluate(el =>
    el.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent).join(" "));
  if (focusOnly) {
    const picker = p.getByLabel("Choose a local replacement");
    assert.match(await descriptionOf(picker), /Checksum mismatch.*Chapter 1 image 1/);
    await picker.focus();
    const valid = { name: "test.png", mimeType: "image/png", buffer: Buffer.from(before[1].content) };
    await picker.setInputFiles(valid);
    await p.keyboard.press("Tab");
    const confirm = button(p, "Replace image");
    await focusedInDialog(confirm);
    assert.match(await descriptionOf(confirm), /Chapter 1 image 1 with test.png/);
    await p.keyboard.press("Tab");
    await focusedInDialog(button(p, "Cancel"));
    await p.keyboard.press("Enter");
    await focusedInDialog(picker);

    // Lose access after the confirmation is visible and the header was
    // readable. Never expose a browser path or leave a stale action enabled.
    await picker.setInputFiles(valid);
    await p.keyboard.press("Tab");
    await focusedInDialog(confirm);
    await p.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        File.prototype.arrayBuffer = read;
        throw new DOMException("private-fixture/rejected.jpg", "NotReadableError");
      };
    });
    await p.keyboard.press("Enter");
    const result = dialog.getByRole("status");
    await result.filter({ hasText: "Could not read the replacement image" }).waitFor();
    await focusedInDialog(result);
    assert.doesNotMatch(await dialog.innerText(), /private-fixture|rejected.jpg/);
    assert.equal(await confirm.count(), 0);
    assert.deepEqual(await snapshot(), before);
    await p.keyboard.press("Tab");
    await focusedInDialog(picker);
    await picker.setInputFiles(valid);
    await p.keyboard.press("Tab");
    await focusedInDialog(confirm);
    await p.keyboard.press("Enter");
    await result.filter({ hasText: "Replaced Chapter 1 image 1" }).waitFor();
    await focusedInDialog(result);
    assert.deepEqual((await snapshot())[0].content, before[1].content);
    for (const target of [p.getByLabel("Verify a trusted backup"), button(p, "Download backup"),
      dialog.locator("summary").filter({ hasText: "Image replacements" })]) {
      await p.keyboard.press("Shift+Tab");
      await focusedInDialog(target);
    }
    await p.keyboard.press("Enter");
    await p.keyboard.press("Tab");
    await focusedInDialog(button(p, "Undo replacement"));
    p.once("dialog", d => d.accept());
    await p.keyboard.press("Enter");
    await result.filter({ hasText: "Restored previous bytes" }).waitFor();
    await focusedInDialog(result);
    assert.deepEqual(await snapshot(), before);
    console.log("PASS unreadable image after confirmation, keyboard retry and byte-exact undo.");
    await button(p, "Verify cabinet").press("Enter");
    await result.filter({ hasText: "Checked 2 pages" }).waitFor();
  }
  const report = await dialog.innerText();
  assert.match(report, /Checksum mismatch/i);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(errors, []);
  console.log(
    "PASS cabinet verification spotted the wrong digest and preserved both IndexedDB entries byte for byte.",
  );
  // A backup can carry a correct transport hash for an already damaged image.
  const [salvage] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Download backup").click(),
  ]);
  const salvagePath = join(dir, "salvage.vitrine");
  await salvage.saveAs(salvagePath);
  const waitMessage = (page, hint) => page.getByRole("dialog").getByRole("status")
    .filter({hasText: hint}).waitFor();
  if (focusOnly) {
    await waitMessage(p, "Download requested.");
    await focusedInDialog(dialog.getByRole("status"));
  }
  const review = await freshCabinet();
  await review.setViewportSize({ width: 320, height: 480 });
  await review.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await button(review, "Cabinet backup").press("Enter");
  const trusted = review.locator("input[accept='.vitrine']");
  if (focusOnly) {
    await review.setViewportSize({ width: 320, height: 240 });
    await stallRead(review, "header", () => trusted.setInputFiles(salvagePath));
    await focusedInDialog(button(review, "Stop backup"));
    await cancelBackup(review);
    await focusedInDialog(review.getByRole("dialog").getByRole("status"));
    assert.equal(await button(review, "Restore into empty cabinet").count(), 0);
  }
  await trusted.setInputFiles(salvagePath);
  await review.getByRole("alert").filter({hasText: "Original checksum mismatches (1)"}).waitFor();
  const recovery = button(review, "Restore into empty cabinet");
  await recovery.waitFor();
  const sheet = review.getByRole("dialog");
  for (const [width, height] of [[320, 480], [568, 240], [320, 240]]) {
    await review.setViewportSize({ width, height });
    await review.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    ));
    assert(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const result = sheet.getByRole("status");
    await focusedInDialog(result);
    assert.equal(await result.evaluate((el) => getComputedStyle(el).fontSize), "32px");
  }
  if (focusOnly) {
    // On the shortest viewport, page through the mismatch warning by keyboard.
    const warning = sheet.getByRole("status");
    const remaining = () => warning.evaluate((result) =>
      result.getBoundingClientRect().bottom -
        result.closest('[role="dialog"]').getBoundingClientRect().bottom,
    );
    let below = await remaining();
    assert(below > 1);
    while (below > 1) {
      const start = await sheet.evaluate((dialog) => dialog.scrollTop);
      await review.keyboard.press("PageDown");
      // Consecutive key presses can merge during animated scrolling.
      await sheet.evaluate(async (dialog, start) => {
        let previous = start;
        let still = 0;
        for (let frame = 0; frame < 120 && still < 3; frame++) {
          await new Promise(requestAnimationFrame);
          const top = dialog.scrollTop;
          still = top > start && top === previous ? still + 1 : 0;
          previous = top;
        }
      }, start);
      const next = await remaining();
      assert(next < below && await warning.evaluate((el) => document.activeElement === el));
      below = next;
    }
  }
  await review.keyboard.press("Tab");
  await focusedInDialog(recovery);
  assert(await recovery.evaluate((el) =>
    document.getElementById(el.getAttribute("aria-describedby"))?.textContent.includes("checksum mismatches"),
  ));
  await review.keyboard.press("Tab");
  await focusedInDialog(button(review, "Close"));
  await review.keyboard.press("Shift+Tab");
  await focusedInDialog(recovery);
  if (focusOnly) {
    await review.keyboard.press("Shift+Tab");
    const update = review.locator("input[accept='.vitrine-delta']");
    await focusedInDialog(update);
    // The status for a damaged original looks the same for full and incremental
    // copies. Restore must identify the selected update as well as the warning.
    await p.locator("input[accept='.vitrine']").setInputFiles(salvagePath);
    await waitMessage(p, "Backup contains source mismatches.");
    const [download] = await Promise.all([
      p.waitForEvent("download"),
      button(p, "Download incremental backup").press("Enter"),
    ]);
    const path = join(dir, "edition-with-a-long-name.vitrine-delta");
    await download.saveAs(path);
    await update.setInputFiles(path);
    const label = sheet.getByText(basename(path), { exact: false });
    await label.waitFor();
    assert(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth));
    await focusedInDialog(sheet.getByRole("status"));
    await review.keyboard.press("Tab");
    await focusedInDialog(recovery);
    const description = await descriptionOf(recovery);
    assert(description.includes(basename(path)) && description.includes("checksum mismatches"));
    await stallRead(review, "header", () => update.setInputFiles(path));
    await cancelBackup(review);
    await focusedInDialog(sheet.getByRole("status"));
    assert.equal(await recovery.count() + await label.count(), 0);
    const damaged = await readFile(path);
    damaged[damaged.length - 1] ^= 1;
    await update.setInputFiles({ name: "bad.vitrine-delta", mimeType: "application/octet-stream", buffer: damaged });
    await waitMessage(review, /damaged|invalid|corrupt/i);
    await focusedInDialog(sheet.getByRole("status"));
    assert.equal(await recovery.count() + await label.count(), 0);
    await review.keyboard.press("Shift+Tab");
    await focusedInDialog(update);
    await review.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
  }
  assert.deepEqual(await snapshot(review), []);
  if (focusOnly) {
    // Restore consumes the detached bytes that passed verification. Removing
    // this disposable download must not strand the keyboard user at Restore.
    await button(review, "Cabinet backup").press("Enter");
    await trusted.setInputFiles(salvagePath);
    await waitMessage(review, "Backup contains source mismatches.");
    await focusedInDialog(sheet.getByRole("status"));
    await rm(salvagePath);
    await review.keyboard.press("Tab");
    await focusedInDialog(recovery);
    await review.keyboard.press("Enter");
    await review.locator(".vt-volume").first().waitFor();
    assert.deepEqual(await snapshot(review), before);
    console.log("PASS keyboard restore after removing the verified backup file.");
  }
  await review.context().close();
  console.log("PASS damaged source flagged despite valid backup file; recovery still available.");
  if (focusOnly) {
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await p.evaluate(() => localStorage.setItem("vitrine-studio-v1", JSON.stringify([{
      id: "test", title: "Incomplete", shelfId: "s1", items: [{ key: "old", label: "Missing chapter" }],
    }])));
    await button(p, "Studio").press("Enter");
    await dialog.getByRole("alert").filter({ hasText: "missing chapters" }).waitFor();
    const close = button(p, "Close Studio");
    await checkDialogWrap(p, close, button(p, "Export history"));
    await dialog.getByLabel("Relink Missing chapter").selectOption({ index: 1 });
    await checkDialogWrap(p, close, button(p, "Export PDF"));
    console.log("PASS selected update, cancellation, corruption and Studio wrap before and after relink.");
    await p.evaluate(() => window.testEdits.saveJobs([2, 3].map(n => ({
      shelfId: "s1", url: "https://example.org/ash-chapter-" + n + "/", label: "Chapter " + n,
      expected: ["https://example.org/" + n + ".png"], missing: ["https://example.org/" + n + ".png"],
      reason: "Network unavailable", state: "incomplete",
    }))));
    await p.reload();
    await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    await button(p, "Retry").first().waitFor();
    await button(p, "Cabinet backup").press("Enter");
    await button(p, "Verify cabinet").press("Enter");
    await waitMessage(p, "Checked 2 pages");
    for (const [i, chapter] of ["Chapter 2", "Chapter 3"].entries()) {
      const repair = await descriptionOf(button(p, "Repair missing pages").nth(i));
      assert(repair.includes(chapter) && repair.includes("missing") && !repair.includes("https://"));
    }
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    const retry = button(p, "Retry");
    assert.match(await descriptionOf(retry.first()), /Chapter 2.*Network unavailable/);
    assert.match(await descriptionOf(retry.last()), /Chapter 3.*Network unavailable/);
    await retry.first().press("Enter");
    const error = p.locator('#vt-import [aria-live="polite"][aria-busy="false"]');
    await error.filter({ hasText: "Offline library test" }).waitFor();
    await p.waitForFunction(() => {
      const target = document.activeElement;
      const box = target.getBoundingClientRect();
      return target.matches('#vt-import [aria-live="polite"]') && box.top >= -1 && box.bottom <= innerHeight + 1;
    });
    console.log("PASS replacement cancel, distinct findings and failed retry feedback at 200% text.");
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(errors, []);
    console.log("PASS backup results, stop, retry and reverse navigation at 200% text in",
      process.env.VITRINE_BROWSER || "chrome");
    return;
  }
  const fileInput = p.getByLabel("Choose a local replacement");
  const replace = button(p,"Replace image");
  await fileInput.setInputFiles({name:"wrong.png",mimeType:"image/png",buffer:Buffer.from("invalid")});
  await replace.click();
  await waitMessage(p,"Choose a JPEG");
  assert.deepEqual(await snapshot(),before);

  const valid = {name:"replacement.png", mimeType:"image/png",buffer:Buffer.from(before[1].content)};
  // Chrome may allow this tiny test DB to exceed its quota even under
  // DevTools origin limits. Inject QuotaExceededError at the precise write.
  // All other operations, including abort, cache checks and reload, use IndexedDB.
  await p.evaluate(()=>{
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
      if(this.name==="pieces" && args[0].imageHistory){
        IDBObjectStore.prototype.put=put;
        throw new DOMException("Injected quota failure", "QuotaExceededError");
      }
      return put.apply(this,args);
    };
  });
  await fileInput.setInputFiles(valid);
  await replace.click();
  await waitMessage(p, /out of room/i);
  assert.deepEqual(await snapshot(),before);
  console.log("PASS invalid image and injected quota failure left the two stored pages untouched.");

  const staleTabs = await Promise.all([1,2,3].map(()=>freshCabinet(p.context())));
  // Exercise transaction rollback after the image and history have been queued.
  await p.evaluate(()=>{
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
      const pending=put.apply(this,args);
      if(this.name==="pieces" && args[0].imageHistory){
        IDBObjectStore.prototype.put=put;
        this.transaction.abort();
      }
      return pending;
    };
  });
  await replace.click();
  await waitMessage(p,/could not be saved|abort/i);
  assert.deepEqual(await snapshot(),before);
  await replace.click();
  await waitMessage(p,"Replaced Chapter 1 image 1");
  const changed=await snapshot();
  assert.deepEqual(changed[1],before[1]);
  assert.equal(changed[0].id,before[0].id);
  assert.equal(changed[0].sourceDigest,before[1].sourceDigest);
  assert.deepEqual(changed[0].content,before[1].content);
  assert.equal(changed[0].imageHistory.length,1);
  assert.deepEqual(changed[0].historyBytes,[before[0].content]);
  await staleTabs[0].evaluate(()=>window.testEdits.updatePiece("test-page-1",{notes:"new note"}));
  await staleTabs[1].evaluate(()=>window.testEdits.movePieces(["test-page-1"],"s1"));
  await staleTabs[2].evaluate(()=>window.testEdits.tagPieces(["test-page-1"],"kept"));
  const annotated=await snapshot();
  assert.equal(annotated[0].notes,"new note");
  assert.deepEqual(annotated[0].tags,["kept"]);
  assert.equal(annotated[0].imageRevision,changed[0].imageRevision);
  assert.deepEqual(annotated[0].historyBytes,changed[0].historyBytes);
  assert.deepEqual(annotated[0].content,changed[0].content);
  await staleTabs[0].evaluate(()=>window.testEdits.updatePiece("test-page-1",{notes:"",tags:[]}));
  await Promise.all(staleTabs.map(page=>page.close()));
  console.log("PASS three stale tabs retained the repaired image, revision and each other's annotations.");
  console.log("PASS forced transaction abort preserved the original. Retry retained the page ID and the adjacent page.");
  await p.reload();
  await button(p,"Cabinet backup").click();
  await button(p,"Verify cabinet").click();
  await waitMessage(p,"0 findings");
  const metadata = { s1: { alternateTitle: "", author: "Rowan", artist: "", tags: [], status: "", notes: "", arcs: [] } };
  await p.evaluate(records => localStorage.setItem("vitrine-series-meta-v1", JSON.stringify(records)), metadata);
  async function stallRead(page, kind, start) {
    await page.evaluate(kind => {
      delete window.releaseRead;
      const start = FileReader.prototype.readAsArrayBuffer;
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        if (kind === "header" ? blob.size !== 4 : blob.type !== "image/png")
          return start.call(this, blob);
        FileReader.prototype.readAsArrayBuffer = start;
        window.releaseRead = () => new Promise(resolve => {
          this.addEventListener("loadend", () => resolve(), { once: true });
          start.call(this, blob);
        });
      };
    }, kind);
    await start();
    await page.waitForFunction(() => !!window.releaseRead);
  }
  async function cancelBackup(page) {
    await button(page, "Stop backup").press("Enter");
    // A delayed file must not keep the dialog busy or restore stale state
    // when the underlying read eventually completes.
    await waitMessage(page, "Backup cancelled.");
    await page.evaluate(() => window.releaseRead());
    await waitMessage(page, "Backup cancelled.");
    await button(page, "Stop backup").waitFor({ state: "hidden" });
  }
  const downloads = [];
  const received = file => downloads.push(file);
  p.on("download", received);
  const saved = await snapshot();
  await stallRead(p, "image", () => button(p, "Download backup").click());
  await cancelBackup(p);
  assert.deepEqual(await snapshot(), saved);
  assert.equal(downloads.length, 0);
  const [download]=await Promise.all([p.waitForEvent("download"),button(p,"Download backup").click()]);
  const path=join(dir,"repaired.vitrine");
  await download.saveAs(path);
  p.off("download", received);
  assert.equal(downloads.length, 1);
  console.log("PASS stopped a stalled original read before release without download or cabinet changes, then retried.");
  const restored=await freshCabinet();
  await button(restored,"Cabinet backup").click();
  await restored.locator("input[accept='.vitrine']").setInputFiles(path);
  await waitMessage(restored,"Verified 2 pages");
  // Hold a real header read so both dismissal paths run mid-verification.
  const fullInput = restored.locator("input[accept='.vitrine']");
  const restoreButton = button(restored, "Restore into empty cabinet");
  await stallRead(restored, "header", () => fullInput.setInputFiles(path));
  assert.equal(await restoreButton.count(), 0);
  await restored.keyboard.press("Escape");
  assert(await restored.getByRole("dialog").isVisible());
  await restored.mouse.click(5, 5);
  assert(await restored.getByRole("dialog").isVisible());
  await restored.evaluate(() => window.releaseRead());
  await waitMessage(restored, "Verified 2 pages");
  await restoreButton.waitFor();
  await restored.keyboard.press("Escape");
  await restored.getByRole("dialog").waitFor({state:"hidden"});
  await button(restored, "Cabinet backup").click();
  await fullInput.waitFor();
  assert.equal(await restoreButton.count(), 0);
  assert.equal(await restored.locator("input[accept='.vitrine-delta']").count(), 0);
  await fullInput.setInputFiles(path);
  await waitMessage(restored, "Verified 2 pages");
  console.log("PASS stalled verification resists Escape and outside clicks, then closes and clears the copy.");
  // Start with a verified copy. Stopping the next check must not bring it back.
  await stallRead(restored, "header", () => fullInput.setInputFiles(path));
  await cancelBackup(restored);
  assert.equal(await restoreButton.count(), 0);
  assert.equal(await restored.locator("input[accept='.vitrine-delta']").count(), 0);
  assert.deepEqual(await snapshot(restored), []);
  await fullInput.setInputFiles(path);
  await waitMessage(restored, "Verified 2 pages");
  await restoreButton.waitFor();
  console.log("PASS cancelled verification revoked the old restore action and allowed a fresh check.");
  // Valid transport checksums alone cannot establish that a journal is safe to
  // render. A malformed selection must also revoke the previous Restore action.
  const json = JSON.stringify({
    shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
    pages: [], preferences: {},
    journal: {
      jobs: [{
        url: "https://example.org/chapter-1/", shelfId: "unsorted", label: { invalid: true },
        expected: [], missing: [], state: "pending", reason: "Interrupted",
      }],
      quarantine: [],
    },
  });
  const index = Buffer.from(JSON.stringify({ format: "vitrine-1", images: [], json }));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(index.length);
  await restored.locator("input[accept='.vitrine']").setInputFiles({
    name: "malformed.vitrine", mimeType: "application/octet-stream",
    buffer: Buffer.concat([size, Buffer.from(createHash("sha256").update(index).digest("hex")), index]),
  });
  await waitMessage(restored, /verified 0 pages|invalid|malformed/i);
  assert.equal(await button(restored, "Restore into empty cabinet").count(), 0);
  assert.deepEqual(await snapshot(restored), []);
  console.log("PASS checksummed malformed journal rejected and previous Restore action removed.");
  await restored.locator("input[accept='.vitrine']").setInputFiles(path);
  await waitMessage(restored,"Verified 2 pages");
  await button(restored,"Restore into empty cabinet").click();
  await restored.locator(".vt-volume").first().waitFor();
  assert.deepEqual(await restored.evaluate(() => JSON.parse(localStorage.getItem("vitrine-series-meta-v1"))), metadata);
  for(const page of [p,restored]){
    await page.reload();
    await button(page,"Cabinet backup").click();
    await page.getByText("Image replacements (1)").click();
    page.once("dialog",d=>d.accept());
    await button(page,"Undo replacement").click();
    await waitMessage(page,"Restored previous bytes");
    await page.reload();
    await page.locator(".vt-volume").first().waitFor();
    const undone=await snapshot(page);
    assert.deepEqual(undone,before);
  }
  await restored.context().close();
  console.log("PASS prior image survived reload and a fresh-profile backup restore. Both rollbacks restored bytes, IDs, digests and placement.");

  // Restore the same full backup in a separate source profile. A real removal,
  // a new PNG and a new resume point must apply as one cumulative change.
  async function loadBase(page, base) {
    await button(page, "Cabinet backup").click();
    await page.locator("input[accept='.vitrine']").setInputFiles(base);
    await waitMessage(page, "Verified 2 pages");
  }
  async function applyCopy(page) {
    await button(page, "Restore into empty cabinet").click();
    await page.locator(".vt-volume").first().waitFor();
  }
  const source = await freshCabinet();
  await loadBase(source, path);
  await applyCopy(source);
  const progress = await source.evaluate(async () => {
    const { removePiece, addPiece } = window.testEdits;
    await removePiece("test-page-2");
    const canvas = document.createElement("canvas");
    canvas.width = 120;
    canvas.height = 170;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#631";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const added = await addPiece({
      shelfId: "s1", title: "Chapter 1 image 3", notes: "New since backup", tags: ["new"],
      sourcePage: "https://example.org/comic/test-chapter-1/",
      imageUrl: "https://example.org/1/3.png", host: "example.org", artist: "",
      width: canvas.width, height: canvas.height, mime: blob.type, blob, order: 2,
      sourceDigest: Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join(""),
    });
    const value = {
      history: [added.id], seen: ["test-page-1"], bookmarks: [added.id],
      page: { "s1\nexample.org|/comic/test|1": added.id },
      exported: [], rtl: false, fit: "width",
    };
    localStorage.setItem("vitrine-progress", JSON.stringify(value));
    return value;
  });
  const expected = JSON.parse(JSON.stringify(await snapshot(source)));
  assert.equal(expected.length, 2);
  assert.ok(expected.some(row => row.id === progress.history[0]));
  assert.ok(!expected.some(row => row.id === "test-page-2"));
  await loadBase(source, path);
  const [increment] = await Promise.all([
    source.waitForEvent("download"),
    button(source, "Download incremental backup").click(),
  ]);
  assert.match(increment.suggestedFilename(), /\.vitrine-delta$/);
  const deltaPath = join(dir, "changed.vitrine-delta");
  await increment.saveAs(deltaPath);
  const [latest] = await Promise.all([
    source.waitForEvent("download"),
    button(source, "Download backup").click(),
  ]);
  const latestPath = join(dir, "changed.vitrine");
  await latest.saveAs(latestPath);
  const delta = await readFile(deltaPath);
  const full = await readFile(latestPath);
  assert.deepEqual(JSON.parse(JSON.stringify(await snapshot(source))), expected);
  assert.ok(delta.length < full.length, "Expected reuse of the base images");
  await source.context().close();
  const destination = await freshCabinet();
  const deltaInput = destination.locator("input[accept='.vitrine-delta']");
  async function rejectedDelta(file, reason, duringVerification) {
    await deltaInput.setInputFiles(file);
    if (duringVerification) await duringVerification();
    await waitMessage(destination, reason);
    assert.equal(await button(destination, "Restore into empty cabinet").count(), 0);
    assert.deepEqual(await snapshot(destination), []);
    assert.equal(await destination.evaluate(() => localStorage.getItem("vitrine-progress")), null);
  }
  // Change an actual on-disk File between reads. A browser may report a
  // stale handle or read the changed file and detect the wrong base.
  const mutablePath = join(dir, "mutable.vitrine");
  const originalBytes = await readFile(path);
  await writeFile(mutablePath, originalBytes);
  await loadBase(destination, mutablePath);
  await writeFile(mutablePath, full);
  await rejectedDelta(deltaPath, /could not be read|different full backup|invalid|damaged|changed/i);
  await button(destination, "Close").click();
  await loadBase(destination, latestPath);
  // A mismatched manifest already rules out this pair. Don't start
  // rechecking a whole drive of PNG payloads after that decision.
  await destination.evaluate(() => {
    const read = FileReader.prototype.readAsArrayBuffer;
    const sizes = [];
    FileReader.prototype.readAsArrayBuffer = function (blob) {
      if (blob.type === "image/png") sizes.push(blob.size);
      return read.call(this, blob);
    };
    window.endWrongBaseProbe = () => {
      FileReader.prototype.readAsArrayBuffer = read;
      delete window.endWrongBaseProbe;
      return sizes;
    };
  });
  await rejectedDelta(deltaPath, /different full backup/i);
  assert.deepEqual(await destination.evaluate(() => window.endWrongBaseProbe()), []);
  console.log("PASS mismatched incremental pair rejected before any image reads.");
  await button(destination, "Close").click();
  await loadBase(destination, path);
  // Stop a real native read while checking the first base image for a
  // delta. The previous full preview cannot become restorable again.
  await destination.evaluate(() => {
    const read = FileReader.prototype.readAsArrayBuffer;
    window.abortedBase = false;
    FileReader.prototype.readAsArrayBuffer = function (blob) {
      if (blob.type !== "image/png") return read.call(this, blob);
      FileReader.prototype.readAsArrayBuffer = read;
      this.addEventListener("abort", () => { window.abortedBase = true; });
      read.call(this, blob);
      document.querySelectorAll("button").forEach(button => {
        if (button.textContent.trim() === "Stop backup") button.click();
      });
    };
  });
  await rejectedDelta(deltaPath, "Backup cancelled.");
  assert.ok(await destination.evaluate(() => window.abortedBase));
  console.log("PASS Stop aborted an in-flight base read and cleared the previous restore action.");
  const corrupt = Buffer.from(delta);
  corrupt[corrupt.length - 1] ^= 1;
  await rejectedDelta({
    name: "corrupt.vitrine-delta", mimeType: "application/octet-stream", buffer: corrupt,
  }, /invalid|damaged/i);
  await button(destination, "Close").click();
  // Pause at the second real base image. The first image has already
  // been checked, and the next native read must see the on-disk change.
  for (const change of ["remove", "replace"]) {
    await writeFile(mutablePath, originalBytes);
    await loadBase(destination, mutablePath);
    await destination.evaluate(() => {
      const read = FileReader.prototype.readAsArrayBuffer;
      let images = 0;
      delete window.resumeBaseRead;
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        if (blob.type !== "image/png" || ++images !== 2) return read.call(this, blob);
        FileReader.prototype.readAsArrayBuffer = read;
        window.resumeBaseRead = () => read.call(this, blob);
      };
    });
    await rejectedDelta(deltaPath, /could not be read|invalid|damaged|changed/i, async () => {
      await destination.waitForFunction(() => !!window.resumeBaseRead);
      assert.equal(await button(destination, "Restore into empty cabinet").count(), 0);
      if (change === "remove") {
        await rm(mutablePath);
      } else {
        const replacement = Buffer.from(originalBytes);
        replacement[replacement.length - 1] ^= 1;
        await writeFile(mutablePath, replacement);
      }
      await destination.evaluate(() => {
        window.resumeBaseRead();
        delete window.resumeBaseRead;
      });
    });
    await button(destination, "Close").click();
  }
  console.log("PASS missing and same-size changed base files during verification left the cabinet and resume point empty.");
  // A successfully verified pair must no longer depend on live file
  // handles. Replace both files before committing the restore.
  await writeFile(mutablePath, originalBytes);
  await loadBase(destination, mutablePath);
  await deltaInput.setInputFiles(deltaPath);
  await waitMessage(destination, "Verified incremental backup");
  await writeFile(mutablePath, full);
  await writeFile(deltaPath, corrupt);
  await applyCopy(destination);
  assert.deepEqual(await snapshot(destination), expected);
  assert.deepEqual(await destination.evaluate(() => JSON.parse(localStorage.getItem("vitrine-progress"))), progress);
  await button(destination, "Resume").click();
  await destination.getByText("2 of 2", { exact: true }).waitFor();
  await destination.reload();
  await button(destination, "Cabinet backup").click();
  await button(destination, "Verify cabinet").click();
  await waitMessage(destination, "0 findings");
  await destination.getByText("Image replacements (1)").click();
  destination.once("dialog", d => d.accept());
  await button(destination, "Undo replacement").click();
  await waitMessage(destination, "Restored previous bytes");
  assert.deepEqual((await snapshot(destination)).find(row => row.id === before[0].id), before[0]);
  await destination.context().close();
  console.log("PASS incremental backup", delta.length, "vs", full.length,
    "bytes. Wrong base and corrupt payload rejected. Verified independent bytes after changing both files, new and deleted pages, resume and prior versions.");

  // Simulate a separate tab changing a row while the confirmation is open.
  // Source metadata is deliberately unchanged to test actual byte comparison.
  const damagePage=async bytes=>p.evaluate(async bytes=>{
    const db=await new Promise((resolve,reject)=>{
      const req=indexedDB.open("vitrine"); req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(req.error);
    });
    try {
      const tx=db.transaction("pieces","readwrite"), store=tx.objectStore("pieces");
      const read=store.get("test-page-1");
      read.onsuccess=()=>{
        const blob=new Blob([new Uint8Array(bytes)],{type:"image/png"});
        store.put({...read.result,blob,bytes:blob.size});
      };
      await new Promise((resolve,reject)=>{
        tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
      });
    } finally { db.close(); }
  },bytes);
  await button(p,"Cabinet backup").click();
  await button(p,"Verify cabinet").click();
  await waitMessage(p,/Checked 2 pages/);
  await fileInput.setInputFiles(valid);
  await damagePage([137,80,78,71,1,2,3,4]);
  const stale = await snapshot();
  await replace.click();
  await waitMessage(p,"Page changed");
  assert.deepEqual(await snapshot(),stale);
  await button(p,"Close").click();
  for (const empty of [false,true]){
    if (empty) await damagePage([]);
    const damaged=await snapshot();
    await p.reload();
    await button(p,"Cabinet backup").click();
    await button(p,"Verify cabinet").click();
    await waitMessage(p,/Checked 2 pages/);
    assert.match(await dialog.innerText(),empty ? /Missing image/ : /Unreadable image/);
    await fileInput.setInputFiles(valid);
    await replace.click();
    await waitMessage(p,"Replaced Chapter 1 image 1");
    await p.reload();
    await button(p,"Cabinet backup").click();
    await p.getByText("Image replacements (1)").click();
    p.once("dialog",d=>d.accept());
    await button(p,"Undo replacement").click();
    await waitMessage(p,"Restored previous bytes");
    assert.deepEqual(await snapshot(),damaged);
    await button(p,"Close").click();
  }
  await damagePage(before[0].content);
  console.log("PASS stale audit confirmation refused. Undecodable and empty images both retained exact original bytes and metadata.");

  // Inject malformed rows only after the UI has a clean in-memory snapshot.
  // Both the first audit and a cold boot must report the bad data, never normalize it.
  const malformed = async (seed = false) => p.evaluate(async (seed)=>{
    const request = req => new Promise((resolve,reject)=>{
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
    });
    const db=await request(indexedDB.open("vitrine"));
    try {
      if (seed) {
        const base=await request(db.transaction("pieces").objectStore("pieces").get("test-page-2"));
        const tx=db.transaction(["shelves","pieces"],"readwrite");
        const store=tx.objectStore("pieces");
        store.put({...base,id:"missing-blob",blob:null});
        store.put({...base,id:"wrong-tags",tags:42});
        store.put({...base,id:"orphan-page",shelfId:"unregistered",order:1690});
        store.put({...base,id:"bad-order",order:"incorrect"});
        store.put({...base,id:"bad-originals",originals:[null]});
        tx.objectStore("shelves").add({id:"bad-shelf",name:null,createdAt:1});
        await new Promise((resolve,reject)=>{
          tx.oncomplete=resolve;
          tx.onabort=()=>reject(tx.error);
        });
      }
      const tx=db.transaction(["pieces","shelves"]);
      const [pages,shelves]=await Promise.all(["pieces","shelves"].map(name=>request(tx.objectStore(name).getAll())));
      return {shelves,pages:await Promise.all(pages.map(async ({blob,...metadata})=>({
        ...metadata,content:blob&&Array.from(new Uint8Array(await blob.arrayBuffer())),
      })))};
    } finally {db.close()}
  },seed);
  const raw=await malformed(true);
  for (const reload of [false,true]){
    if(reload) await p.reload();
    await button(p,"Cabinet backup").click();
    await button(p,"Verify cabinet").click();
    await waitMessage(p,/Checked 3 pages/);
    const detail=await dialog.innerText();
    for(const expected of ["missing-blob","wrong-tags","bad-order","bad-originals","Malformed shelf record","missing shelf"]){
      assert.ok(detail.includes(expected),expected+" absent from "+detail);
    }
    await button(p,"Download backup").click();
    await waitMessage(p,/Backup stopped/);
    assert.deepEqual(await malformed(),raw);
    await button(p,"Close").click();
  }
  assert.deepEqual(errors,[]);
  console.log("PASS malformed shelves, metadata, orphan records and missing blobs detected before and after cold boot. Backup failed closed and raw data stayed intact.");

}

try {
  await run();
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
