// Run from the repository root after npm ci: node scripts/book-browser.mjs
// Add --folder-only to stop after local CBZ and folder checks.
// Add --native-only with node --experimental-strip-types for the isolated CLI handoff.
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
// VITRINE_BROWSER=webkit VITRINE_PDF_TRANSFER_CYCLES=8 node scripts/book-browser.mjs
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDialogWrap } from "./dialog-wrap.mjs";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const cycles = Number(process.env.VITRINE_PDF_TRANSFER_CYCLES ?? 1);
assert.ok(Number.isSafeInteger(cycles) && cycles > 0, "Expected a positive PDF transfer cycle count.");
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".book-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  // The fixture's Vite root is temporary. Include the actual components
  // so Tailwind emits the same dialog layout utilities as the app.
  await writeFile(join(dir, "library.css"), '@import "../src/styles.css"; @source "../src";');
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/entry.tsx"></script>',
  );
  await writeFile(
    join(dir, "entry.tsx"),
    `
    import "./library.css";
    import * as cabinet from "../src/lib/cabinet-store";
    window.cabinet=cabinet;
    import { holdPage, readImportArchive } from "../src/lib/import-journal";
    window.journal={holdPage,readImportArchive};
    import { toast } from "sonner";
    window.notices=()=>toast.getHistory().map(item=>item.title);
    import {createRoot} from "react-dom/client";
    import {CabinetApp} from "../src/components/cabinet/app";
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async ({data}) => ({
      pageUrl:data.url,host:"example.org",siteName:"Test",credit:"",title:"Ash Chapter 1",
      images:Array.from({length:6},(_,i)=>({url:"https://example.org/ash/"+i+".png",alt:"Chapter 1 image "+(i+1),kind:"page"})),follow:[]
    });
  `,
  );
  await build({
    root: dir,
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
  async function checkBooks() {
    const errors = [];
    async function freshPage() {
      const page = await browser.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      page.setDefaultTimeout(30000);
      // Serve only this build. The test never needs the live network.
      // WebKit routes local blob URLs too. Never abort the reader’s own images.
      await page.route(/^(?!blob:)/, (route) => {
        const url = new URL(route.request().url());
        if (
          url.origin !== origin ||
          !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
        )
          return route.abort();
        return route.fulfill({
          path: join(dir, "dist", url.pathname === "/" ? "index.html" : url.pathname),
        });
      });
      await page.goto(origin);
      return page;
    }
    const page = await freshPage();
    const { default: JSZip } = await import("jszip");
    const zip = new JSZip();
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const carry = process.argv.includes("--native-position");
    const nativeOnly = carry || process.argv.includes("--native-only");
    if (nativeOnly || process.argv.includes("--native")) {
      const { checkCameraBackup } = await import("./offline-orientation.mjs");
      await checkCameraBackup(page, freshPage);
      const { openLocalLibrary } = await import("../src/desktop/local-library.ts");
      const nativeRoot = join(dir, "catalog");
      const source = join(dir, "native-source");
      const run = (...args) => {
        const output = execFileSync(
          process.execPath,
          ["--experimental-strip-types", join(root, "scripts/native-import.mjs"), ...args],
          { encoding: "utf8", timeout: 30000, env: { ...process.env, NODE_NO_WARNINGS: "1" } },
        );
        return JSON.parse(output.trim().split("\n").at(-1));
      };
      const title = "Café & Ink";
      // Independent colors and file paths catch reordered or substituted bytes.
      const names = [2, 10].flatMap((chapter) =>
        [1, 2, 10].map((page) => "Chapter " + chapter + "/" + page + ".png"),
      );
      const art = await page.evaluate((names) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 8;
        const ctx = canvas.getContext("2d");
        return names.map((_, i) => {
          ctx.fillStyle = "rgb(" + (10 + i * 40) + ",40,90)";
          ctx.fillRect(0, 0, 8, 8);
          return canvas.toDataURL().split(",")[1];
        });
      }, names);
      assert.equal(new Set(art).size, names.length);
      const images = art.map((data) => Buffer.from(data, "base64"));
      for (const chapter of [10, 2])
        await mkdir(join(source, "Chapter " + chapter), { recursive: true });
      for (let i = names.length - 1; i >= 0; i--)
        await writeFile(join(source, names[i]), images[i]);
      assert.deepEqual(run("stage", source, nativeRoot), { state: "queued", pages: 6, ignored: 0 });
      assert.deepEqual(run("resume", source, nativeRoot), {
        state: "finished",
        saved: 6,
        pendingJobs: 0,
        pendingPages: 0,
        pending: 0,
      });
      // Recreate the v1 schema on this throwaway catalog. Confirm the
      // source before disconnecting it for the offline transfer.
      const { DatabaseSync } = await import("node:sqlite");
      const path = join(nativeRoot, "catalog.sqlite");
      const legacy = new DatabaseSync(path);
      try {
        legacy.exec("DROP TABLE source_binding; PRAGMA user_version=1;");
      } finally {
        legacy.close();
      }
      const upgraded = await openLocalLibrary(nativeRoot, source);
      upgraded.close();
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(check.prepare("PRAGMA user_version").get().user_version, 2);
      } finally {
        check.close();
      }
      await rename(source, source + ".away");
      assert.equal(run("check", nativeRoot).verified, 6);
      const transfer = join(dir, "test.vitrine");
      const detached = join(dir, "detached.vitrine");
      if (carry) {
        const { openResumableBook } = await import("../src/desktop/offline-resume.ts");
        const book = await openResumableBook(nativeRoot);
        try {
          assert.equal(book.resume().status, "none");
          assert.deepEqual((await book.read(5)).bytes, images[4]);
          book.remember(5);
        } finally {
          book.close();
        }
      }
      const receipt = run(carry ? "transfer-position" : "transfer", nativeRoot, transfer, title);
      assert.equal(receipt.state, "transferred");
      assert.equal(receipt.bytes, (await readFile(transfer)).length);
      const target = await freshPage();
      const action = (name) => target.getByRole("button", { name, exact: true });
      // Ordinary transfers omit browser preferences. Even the original spelling
      // of an existing notebook must survive the restore and the next delta.
      await target.evaluate(() => localStorage.setItem("vitrine-notebook-v1", "[ ]"));
      await action("Cabinet backup").click();
      const picker = target.locator("input[accept='.vitrine']");
      await picker.evaluate((input) =>
        input.addEventListener(
          "change",
          () => {
            window.selectedTransfer = input.files[0];
          },
          { once: true },
        ),
      );
      await picker.setInputFiles(transfer);
      await target.getByText(/Verified 6 pages and 0 hidden images/).waitFor();
      await action("Restore into empty cabinet").waitFor();
      await rename(transfer, detached);
      const stillReadable = await target.evaluate(() => {
        const file = window.selectedTransfer;
        delete window.selectedTransfer;
        return file
          .slice(0, 1)
          .arrayBuffer()
          .then(
            () => true,
            () => false,
          );
      });
      assert.equal(stillReadable, false, "Selected file was still accessible after rename");
      await action("Restore into empty cabinet").click();
      await target.locator(".vt-volume").filter({ hasText: title }).waitFor();
      await target.reload();
      assert.equal(await target.evaluate(() => localStorage.getItem("vitrine-notebook-v1")), "[ ]");
      if (carry) {
        await target.locator(".vt-feature").getByText(/Page 2 of 3/).waitFor();
        assert.equal(await target.evaluate(() => localStorage.getItem("vitrine-transfer-position-v1")), null);
      }
      await action(carry ? "Resume" : "Start reading").click();
      await target
        .locator(".vr-stage img")
        .first()
        .evaluate((img) => img.decode());
      if (carry) {
        const pixel = await target.locator(".vr-stage img").first().evaluate((img) => {
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.drawImage(img, 0, 0);
          return Array.from(ctx.getImageData(1, 1, 1, 1).data);
        });
        assert.deepEqual(pixel, [170, 40, 90, 255]);
      }
      const readPages = async () => {
        const c = window.cabinet;
        const pages = c
          .getCabinetSnapshot()
          .pieces.slice()
          .sort((a, b) => a.order - b.order);
        return Promise.all(
          pages.map(async (p) => [
            p.order,
            p.title,
            c.getCabinetSnapshot().shelves.find((s) => s.id === p.shelfId)?.name,
            p.notes,
            p.sourceDigest,
            Array.from(new Uint8Array(await c.pieceBlob(p.id).arrayBuffer())),
          ]),
        );
      };
      const reading = await target.evaluate(readPages);
      assert.deepEqual(
        reading,
        names.map((name, index) => [
          index,
          name.split("/")[0] + " Page " + ((index % 3) + 1),
          title,
          title + "/" + name,
          createHash("sha256").update(images[index]).digest("hex"),
          Array.from(images[index]),
        ]),
      );
      await action("Library").click();
      // A visible edit distinguishes the incremental restore from its base.
      await target.evaluate(() => {
        const c = window.cabinet;
        return c.tagPieces(
          c.getCabinetSnapshot().pieces.map((p) => p.id),
          "Proofed",
        );
      });
      await action("Cabinet backup").click();
      await picker.setInputFiles(detached);
      const [download] = await Promise.all([
        target.waitForEvent("download"),
        action("Download incremental backup").click(),
      ]);
      const { decodeBackup } = await import("../src/lib/backup.ts");
      const update = join(dir, "edited.vitrine-delta");
      await download.saveAs(update);
      await download.delete();
      const delta = await readFile(update);
      // Four-byte index length and 64-byte checksum, with no image payload.
      assert.equal(delta.length, 68 + delta.readUInt32BE(0));
      const updated = await decodeBackup(new Blob([delta]), new Blob([await readFile(detached)]));
      assert.equal(updated.preferences["vitrine-notebook-v1"], "[ ]");
      assert.deepEqual(
        await Promise.all(
          updated.pages
            .sort((a, b) => a.order - b.order)
            .map(async (page) => [
              page.order,
              page.title,
              updated.shelves.find((s) => s.id === page.shelfId)?.name,
              page.notes,
              page.sourceDigest,
              Array.from(new Uint8Array(await page.blob.arrayBuffer())),
            ]),
        ),
        reading,
      );
      // Only the two exported files travel to the next browser profile.
      await target.context().close();
      await rm(source + ".away", { recursive: true });
      await rm(nativeRoot, { recursive: true });
      const fresh = await freshPage();
      const click = (name) => fresh.getByRole("button", { name, exact: true }).click();
      await click("Cabinet backup");
      assert.equal(await fresh.evaluate(() => localStorage.getItem("vitrine-notebook-v1")), null);
      await fresh.locator("input[accept='.vitrine']").setInputFiles(detached);
      await fresh.getByText(/Verified 6 pages and 0 hidden images/).waitFor();
      await fresh.locator("input[accept='.vitrine-delta']").setInputFiles(update);
      await fresh.getByRole("status").filter({ hasText: "Verified incremental backup." }).waitFor();
      await rm(detached);
      await rm(update);
      await click("Restore into empty cabinet");
      await fresh.locator(".vt-volume").filter({ hasText: title }).waitFor();
      await fresh.reload();
      await fresh.locator(".vt-volume").filter({ hasText: title }).waitFor();
      assert.deepEqual(await fresh.evaluate(readPages), reading);
      assert.equal(await fresh.evaluate(() => localStorage.getItem("vitrine-notebook-v1")), "[ ]");
      assert.equal(
        await fresh.evaluate(() =>
          window.cabinet.getCabinetSnapshot().pieces.every((p) => p.tags.includes("Proofed")),
        ),
        true,
      );
      if (carry) {
        await fresh.locator(".vt-feature").getByText(/Page 2 of 3/).waitFor();
        const position = await fresh.evaluate(() => {
          const { history, seen } = JSON.parse(localStorage.getItem("vitrine-progress"));
          const saved = window.cabinet.getCabinetSnapshot().pieces.find(p => p.id === history[0]);
          return [history.length, seen.length, saved.notes];
        });
        assert.deepEqual(position, [1, 1, title + "/" + names[4]]);
        console.log("PASS one desktop position resumed at the expected chapter, page and pixel and survived a fresh incremental restore.");
      }
      await fresh.context().close();
      assert.deepEqual(errors, []);
      console.log(
        "PASS second profile restored all six pages and tags after removal of both files.",
      );
      console.log(
        "PASS CLI stage, resume, v1 upgrade, offline transfer, rename after verification, six ordered titles and hashes, reader decode and metadata-only incremental backup with notebook preserved.",
        { bytes: receipt.bytes, deltaBytes: delta.length },
      );
      if (nativeOnly) return;
    }
    for (const item of ["10", "2", "1"]) zip.file("0001-Chapter-012.5/" + item + ".png", bytes);
    zip.file(
      "0001-Chapter-012.5/ComicInfo.xml",
      "<ComicInfo><Series>Proof &amp; Ink</Series></ComicInfo>",
    );
    const file = {
      name: "proof.cbz",
      mimeType: "application/zip",
      buffer: await zip.generateAsync({
        type: "nodebuffer",
        compression: "DEFLATE",
      }),
    };
    const input = page.locator('input[accept*=".cbz"]');
    const broken = new JSZip();
    broken.file("Private?source=folio.invalid.png", "not a picture");
    await input.setInputFiles({
      name: "broken.cbz",
      mimeType: "application/zip",
      buffer: await broken.generateAsync({ type: "nodebuffer" }),
    });
    await page.locator("p").filter({ hasText: "Unrecognized image at page 1." }).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /folio\.invalid/);
    assert.equal(await page.locator(".vt-volume").count(), 0);
    console.log("PASS corrupt CBZ reported its page number without exposing the inner filename.");
    await input.setInputFiles(file);
    await page.locator(".vt-volume").first().waitFor();
    assert.match(await page.locator("body").innerText(), /Proof & Ink/);
    await page.reload();
    await page.locator(".vt-volume").first().click();
    await page.locator(".vt-chapter").first().waitFor();
    assert.match(await page.locator(".vt-chapter").first().innerText(), /Chapter 12\.5/);
    const rows = await page.evaluate(async () => {
      const db = await new Promise((resolve) => {
        const r = indexedDB.open("vitrine");
        r.onsuccess = () => resolve(r.result);
      });
      const rows = await new Promise((resolve) => {
        const r = db.transaction("pieces").objectStore("pieces").getAll();
        r.onsuccess = () => resolve(r.result);
      });
      return Promise.all(
        rows
          .sort((a, b) => a.order - b.order)
          .map(async (p) => [p.notes, Array.from(new Uint8Array(await p.blob.arrayBuffer()))]),
      );
    });
    assert.deepEqual(
      rows,
      ["1", "2", "10"].map((n) => ["0001-Chapter-012.5/" + n + ".png", Array.from(bytes)]),
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS CBZ import, ComicInfo, natural ordering, reload and byte-for-byte verification.",
    );
    // Select an actual directory in a local browser profile via the visible control.
    const shelfDir = join(dir, "Stories");
    const bookRows = async (tag = "folder") =>
      page.evaluate(async (tag) => {
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open("vitrine");
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        try {
          const items = await new Promise((resolve, reject) => {
            const r = db.transaction("pieces").objectStore("pieces").getAll();
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
          return Promise.all(
            items
              .filter((item) => item.tags.includes(tag))
              .sort((a, b) => a.order - b.order)
              .map(async (row) => ({
                name: row.notes,
                id: row.id,
                digest: row.sourceDigest,
                bytes: Array.from(new Uint8Array(await row.blob.arrayBuffer())),
              })),
          );
        } finally {
          db.close();
        }
      }, tag);
    for (const label of ["Chapter 10", "Chapter 2"]) {
      const destination = join(shelfDir, label);
      await mkdir(destination, { recursive: true });
      for (const n of [10, 1, 2]) await writeFile(join(destination, n + ".png"), bytes);
    }
    await writeFile(join(shelfDir, "notes.txt"), "ignored");
    // Regrouping now waits on a real metadata read before rebuilding the selector.
    await writeFile(join(shelfDir, "Chapter 2", "ComicInfo.xml"), "<ComicInfo/>");
    const button = (name) => page.getByRole("button", { name, exact: true });
    // Hold one read to exercise real cancellation without timing a fast local disk.
    const pauseRead = (name, size) =>
      page.evaluate(
        ({ name, size }) => {
          window.pendingRead = null;
          const read = FileReader.prototype.readAsArrayBuffer;
          FileReader.prototype.readAsArrayBuffer = function (blob) {
            if (blob.name !== name || (size !== undefined && blob.size !== size))
              return read.call(this, blob);
            FileReader.prototype.readAsArrayBuffer = read;
            const abort = this.abort.bind(this);
            this.abort = () => {
              window.pendingRead.aborted = true;
              abort();
            };
            window.pendingRead = {
              aborted: false,
              resume: () => read.call(this, blob),
              release: () => read.call(this, new Blob(["x"])),
              deny: () => {
                Object.defineProperty(this, "error", {
                  value: new DOMException("private-fixture/folio", "NotAllowedError"),
                });
                this.dispatchEvent(new ProgressEvent("loadend"));
              },
            };
          };
        },
        { name, size },
      );
    const selectFolder = async (directory = shelfDir) => {
      if (!(await button("Folder").isVisible())) await button("Add titles").press("Enter");
      const [dialog] = await Promise.all([
        page.waitForEvent("filechooser"),
        button("Folder").press("Enter"),
      ]);
      await dialog.setFiles(directory);
      await page.getByRole("heading", { name: "Import a folder" }).waitFor();
      await page.getByLabel("Series name").first().waitFor();
    };
    await page.reload();
    await page.locator(".vt-volume").first().waitFor();
    await selectFolder();
    assert.equal(await page.getByLabel("Series name").inputValue(), "Stories");
    assert.deepEqual(
      await page
        .getByRole("dialog")
        .locator("input[aria-label^='Chapter label']")
        .evaluateAll((nodes) => nodes.map((n) => n.value)),
      ["Chapter 2", "Chapter 10"],
    );
    assert.match(await page.getByRole("dialog").innerText(), /1 files? ignored/);
    await page.setViewportSize({ width: 320, height: 720 });
    await button("Preview Stories/Chapter 2").click();
    const preview = page.getByRole("dialog");
    await preview.getByAltText("Preview of 1.png").waitFor();
    assert.equal(await preview.evaluate((e) => e.scrollWidth <= e.clientWidth), true);
    await preview.getByLabel("Page order").selectOption("2");
    await preview.getByAltText("Preview of 10.png").waitFor();
    const order = preview.getByLabel("Page order");
    await pauseRead("1.png");
    await order.selectOption("0");
    await page.waitForFunction(() => window.pendingRead);
    await order.selectOption("1");
    await preview.getByAltText("Preview of 2.png").waitFor();
    assert.ok(await page.evaluate(() => window.pendingRead.aborted));
    await page.evaluate(() => window.pendingRead.release());
    assert.equal(await preview.getByRole("alert").count(), 0);
    await pauseRead("1.png");
    await order.selectOption("0");
    await page.waitForFunction(() => window.pendingRead);
    await page.evaluate(() => window.pendingRead.release());
    await preview
      .getByRole("alert")
      .filter({ hasText: "File changed during import. Select it again." })
      .waitFor();
    await order.selectOption("1");
    await preview.getByAltText("Preview of 2.png").waitFor();
    assert.equal(await preview.getByRole("alert").count(), 0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await button("Cancel").click();
    assert.deepEqual(await bookRows(), []);
    await selectFolder();
    // The first page passed decoding. Losing access to the next file must
    // not save a prefix, and choosing the same directory again must work.
    const magnify = async () => {
      await page.setViewportSize({ width: 320, height: 240 });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "200%";
        document.body.style.fontSize = "1rem";
      });
    };
    await magnify();
    // Confirm the temporary fixture rendered the same bounded sheet as the app.
    assert(
      await preview.evaluate(
        (el) => el.clientHeight <= innerHeight && el.scrollHeight > el.clientHeight,
      ),
    );
    await checkDialogWrap(page, button("Close folder import"), button("Import selected"));
    const group = preview.getByRole("combobox", { name: /Group as/ });
    const onscreen = (control, focused = true) =>
      control.evaluate((el, focused) => {
        const rect = el.getBoundingClientRect();
        return (!focused || document.activeElement === el) &&
          rect.top >= 0 && rect.bottom <= innerHeight &&
          el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }, focused);
    await page.keyboard.press("Tab");
    assert(await onscreen(group));
    const regroup = async (layout) => {
      if (process.env.VITRINE_BROWSER === "webkit") await group.selectOption(layout);
      else await page.keyboard.press(layout === "library" ? "End" : "Home");
    };
    const draftNames = preview.getByLabel("Series name");
    const chapterTwoLabel = preview.getByLabel("Chapter label for Stories/Chapter 2", { exact: true });
    const draftTitle = "Stories revised";
    const draftLabel = "Chapter 12";
    for (const [field, value] of [[draftNames, draftTitle], [chapterTwoLabel, draftLabel]]) {
      await field.press("ControlOrMeta+a");
      await page.keyboard.insertText(value);
      assert.equal(await field.inputValue(), value);
    }
    const checkFolderDrafts = async (layout) => {
      assert.equal(await chapterTwoLabel.inputValue(), draftLabel);
      const titles = await draftNames.evaluateAll((fields) => fields.map((field) => field.value));
      if (layout === "series") assert.deepEqual(titles, [draftTitle]);
      else assert(!titles.includes(draftTitle), "A split volume inherited the collection title");
    };
    // Keep Chapter 2 out of this batch. The other chapter has the same
    // image names, so the cancellation and retry checks still run on it.
    const chapterTwo = preview.getByRole("checkbox", { name: /Stories\/Chapter 2/ });
    await chapterTwo.press("Space");
    assert(!(await chapterTwo.isChecked()));
    await group.focus();
    await pauseRead("ComicInfo.xml");
    await regroup("library");
    await page.waitForFunction(() => window.pendingRead);
    await page.evaluate(() => window.pendingRead.deny());
    await preview.getByText(/Could not regroup these chapters/).waitFor();
    assert.doesNotMatch(await preview.innerText(), /private-fixture/);
    assert.equal(await group.inputValue(), "series");
    assert(!(await chapterTwo.isChecked()));
    await checkFolderDrafts("series");
    await group.focus();
    console.log("PASS denied metadata read retained drafts and exclusions for retry.");
    // Moving to Close during a slow read must cancel the planned focus return.
    await pauseRead("ComicInfo.xml");
    await regroup("library");
    await page.waitForFunction(() => window.pendingRead);
    await page.keyboard.press("Tab");
    assert(await onscreen(button("Close folder import")));
    await page.evaluate(() => window.pendingRead.resume());
    await preview.getByLabel("Series name").first().waitFor();
    assert.equal(await group.inputValue(), "library");
    assert(await onscreen(button("Close folder import")), "Regrouping stole focus from Close");
    assert(!(await chapterTwo.isChecked()), "Slow regrouping reselected Chapter 2");
    await checkFolderDrafts("library");
    await page.keyboard.press("Tab");
    assert(await onscreen(group));
    for (const [layout, count] of [["series", 1], ["library", 2], ["series", 1]]) {
      await regroup(layout);
      await preview.getByLabel("Series name").first().waitFor();
      assert.equal(await preview.getByLabel("Series name").count(), count);
      assert(await onscreen(group), "Regrouping lost the keyboard position");
      assert(!(await chapterTwo.isChecked()), "Regrouping reselected Chapter 2");
      await checkFolderDrafts(layout);
    }
    console.log("PASS keyboard grouping and Close retained focus across ComicInfo reads.");
    await pauseRead("2.png");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    assert(await onscreen(button("Import selected")));
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.pendingRead);
    const checking = preview.getByRole("progressbar", { name: "Checking images" });
    assert.equal(await checking.getAttribute("value"), "1");
    assert(await onscreen(checking, false), "Progress hidden above Cancel import");
    assert(await onscreen(button("Cancel import")));
    await page.keyboard.press("Space");
    const stopped = preview.getByRole("status");
    await preview.getByText(/Cancelled before saving/).waitFor();
    assert(await onscreen(stopped));
    await page.evaluate(() => window.pendingRead.deny());
    assert.deepEqual(await bookRows(), []);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert(await onscreen(button("Import selected")));
    await pauseRead("2.png");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.pendingRead);
    await page.evaluate(() => window.pendingRead.deny());
    const alert = preview.getByRole("alert");
    await alert.waitFor();
    assert.match(await alert.innerText(), /Check access and select it again/);
    assert.doesNotMatch(await alert.innerText(), /private-fixture/);
    assert(
      await alert.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          document.activeElement === el &&
          r.top >= 0 &&
          document.elementFromPoint(r.x + r.width / 2, r.top + 8) === el
        );
      }),
      "The denied read left its recovery message offscreen",
    );
    await page.keyboard.press("Tab");
    assert(await button("Cancel").evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Enter");
    await preview.waitFor({ state: "hidden" });
    await page.waitForFunction(
      (el) => document.activeElement === el,
      await button("Folder").elementHandle(),
    );
    console.log("PASS regrouping, progress, stop, keyboard retry and denied read at 320×240 and 200% text.");
    await page.evaluate(() => {
      document.body.style.removeProperty("font-size");
      document.documentElement.style.removeProperty("font-size");
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.deepEqual(await bookRows(), []);
    await selectFolder();
    assert(await chapterTwo.isChecked(), "A fresh picker inherited an earlier exclusion");
    assert.equal(await draftNames.inputValue(), "Stories");
    assert.equal(await chapterTwoLabel.inputValue(), "Chapter 2");
    console.log("PASS regrouping retained drafts and exclusions only until a fresh folder selection.");
    await pauseRead("1.png");
    await page.setViewportSize({ width: 320, height: 480 });
    await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    assert(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await button("Import selected").press("Enter");
    await page.waitForFunction(() => window.pendingRead);
    const status = preview.getByRole("status");
    assert.match(await status.innerText(), /Checking images/);
    assert(await button("Cancel import").evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Space");
    assert.ok(await page.evaluate(() => window.pendingRead.aborted));
    // The operating system has not completed the read. Retry before allowing
    // the first attempt's permission error to arrive.
    await preview.getByText("Cancelled before saving. Your cabinet is unchanged.").waitFor();
    assert.deepEqual(await bookRows(), []);
    assert(await button("Import selected").evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Enter");
    await page.getByText(/6 pages added/).waitFor();
    await page.evaluate(() => window.pendingRead.deny());
    assert.equal(await preview.getByRole("alert").count(), 0);
    assert(await button("Done").evaluate((el) => el === document.activeElement));
    await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
    await page.setViewportSize({ width: 1280, height: 800 });
    console.log("PASS preview switching, denied file, reselection and retry before a cancelled read settles.");
    await page.keyboard.press("Enter");
    await preview.waitFor({ state: "hidden" });
    await page.reload();
    await page.locator(".vt-volume").filter({ hasText: "Stories" }).click();
    assert.deepEqual(await page.locator(".vt-chapter .truncate").allTextContents(), [
      "Chapter 2",
      "Chapter 10",
    ]);
    const first = await bookRows();
    assert.deepEqual(
      first.map((row) => row.name),
      [2, 10].flatMap((ch) => [1, 2, 10].map((n) => "Stories/Chapter " + ch + "/" + n + ".png")),
    );
    for (const row of first) {
      assert.deepEqual(row.bytes, Array.from(bytes));
      assert.equal(row.digest, createHash("sha256").update(bytes).digest("hex"));
    }
    await magnify();
    const read = page.locator(".vt-chapter").first().getByRole("button", { name: "Read", exact: true });
    await read.press("Enter");
    const area = page.getByLabel("Reading area", { exact: true });
    await area.waitFor();
    assert(await onscreen(area));
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => document.querySelector('input[aria-label="Page"]')?.value === "2");
    await button("Library").press("Enter");
    await read.waitFor();
    assert(await onscreen(read));
    await page.reload();
    await magnify();
    await button("Resume").press("Enter");
    await area.waitFor();
    assert(await onscreen(area));
    assert.equal(await page.getByRole("slider", { name: "Page", exact: true }).inputValue(), "2");
    assert.match(await page.locator(".vr-tools h2").innerText(), /Stories.*Chapter 2/s);
    await button("Library").press("Enter");
    await button("Resume").waitFor();
    assert(await onscreen(button("Resume")));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await page.locator(".vt-volume").first().waitFor();
    console.log("PASS resumed the retried folder on page 2 after reload and returned focus to Resume.");
    await selectFolder();
    await button("Import selected").click();
    await page.getByText(/0 pages added.*6 already saved/).waitFor();
    await button("Done").click();
    assert.deepEqual(await bookRows(), first);
    await writeFile(join(shelfDir, "Chapter 2", "2.png"), "not a picture");
    await selectFolder();
    await button("Import selected").click();
    await page
      .getByRole("dialog")
      .getByRole("alert")
      .filter({ hasText: "Unrecognized image" })
      .waitFor();
    await button("Cancel").click();
    assert.deepEqual(await bookRows(), first);
    const multi = join(dir, "Library");
    for (const name of ["Saga 10", "Saga 2"]) {
      const target = join(multi, name, "Chapter 1");
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "1.png"), bytes);
    }
    await selectFolder(multi);
    const names = page.getByLabel("Series name");
    assert.deepEqual(await names.evaluateAll((inputs) => inputs.map((i) => i.value)), [
      "Saga 2",
      "Saga 10",
    ]);
    await names.first().fill("The Selected Saga");
    await page.getByRole("checkbox", { name: /Saga 10/ }).uncheck();
    await button("Import selected").click();
    await page.getByText(/1 page added/).waitFor();
    await button("Done").click();
    await page.reload();
    await page.locator(".vt-volume").filter({ hasText: "The Selected Saga" }).waitFor();
    assert.equal(await page.locator(".vt-volume").filter({ hasText: "Saga 10" }).count(), 0);
    assert.equal((await bookRows()).length, 7);
    console.log(
      "PASS mobile file preview, natural series order, edited title and selective import.",
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS folder picker, chapter and page ordering, cancellation, byte-for-byte reload, duplicate reimport and invalid file rejection.",
    );
    if (process.argv.includes("--folder-only")) return;
    const { PDFDocument, rgb } = await import("pdf-lib");
    const pdf = await PDFDocument.create();
    for (const [w, h, color] of [
      [160, 240, rgb(1, 0, 0)],
      [300, 120, rgb(0, 0, 1)],
    ]) {
      const sheet = pdf.addPage([w, h]);
      sheet.drawRectangle({ x: 0, y: 0, width: w, height: h, color });
      if (w === 160) sheet.drawText("Garnet", { x: 16, y: 120, size: 12 });
    }
    const book = {
      name: "Mineral Chapter 7.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(await pdf.save()),
    };
    const imported = async (target = page) =>
      target.evaluate(async () => {
        const request = indexedDB.open("vitrine");
        const db = await new Promise((resolve) => {
          request.onsuccess = () => resolve(request.result);
        });
        const q = db.transaction("pieces").objectStore("pieces").getAll();
        const all = await new Promise((resolve) => {
          q.onsuccess = () => resolve(q.result);
        });
        db.close();
        return Promise.all(
          all
            .filter((row) => row.tags.includes("PDF render"))
            .sort((a, b) => a.order - b.order)
            .map(async (row) => {
              // Check the stored bytes independently of download event handling.
              for (const [blob, digest] of [
                [row.blob, row.sourceDigest],
                ...(row.pdfSource ? [[row.pdfSource.blob, row.pdfSource.digest]] : []),
              ]) {
                const bytes = await blob.arrayBuffer();
                const hash = await crypto.subtle.digest("SHA-256", bytes);
                const hex = Array.from(new Uint8Array(hash), (b) =>
                  b.toString(16).padStart(2, "0"),
                ).join("");
                if (hex !== digest) throw Error("Stored PDF or page checksum mismatch");
              }
              const image = await createImageBitmap(row.blob);
              const ctx = new OffscreenCanvas(1, 1).getContext("2d");
              ctx.drawImage(image, 0, 0);
              image.close();
              if (row.order === 1) {
                const box = row.pageText?.boxes[0];
                if (
                  row.pageText?.source !== "pdf" ||
                  row.pageText.digest !== row.sourceDigest ||
                  box?.text !== "Garnet" ||
                  Math.abs(box.x - 0.1) > 0.001 ||
                  Math.abs(box.y - 0.45) > 0.001 ||
                  box.w < 0.2 ||
                  Math.abs(box.h - 0.05) > 0.001
                )
                  throw Error("PDF text layer or coordinates incorrect");
              } else if (row.pageText) throw Error("Unexpected text on image-only page");
              return [
                row.width,
                row.height,
                ...ctx.getImageData(0, 0, 1, 1).data,
                row.pdfSource?.digest ?? null,
              ];
            }),
        );
      });
    await page.setViewportSize({ width: 1280, height: 844 });
    for (const [source, kind] of [[file, "Archive"], [book, "PDF"]]) {
      const stalled = { ...source, name: "Detached-" + source.name };
      await pauseRead(stalled.name);
      await input.setInputFiles(stalled);
      await page.waitForFunction(() => window.pendingRead);
      await button("Stop").click();
      await page.getByText(kind + " import cancelled", { exact: true }).waitFor();
      await button("Stop").waitFor({ state: "hidden" });
      assert.ok(await page.evaluate(() => window.pendingRead.aborted));
      await page.evaluate(() => window.pendingRead.deny());
      assert.doesNotMatch(await page.locator("body").innerText(), /private-fixture/);
    }
    assert.deepEqual(await imported(), []);
    assert.deepEqual(errors, []);
    console.log("PASS Stop released stalled CBZ and PDF reads before late permission errors.");
    // Stop while the new shelf write is in flight. The transaction may
    // already have scheduled both rendered pages, but none may survive.
    const storedIds = () => page.evaluate(async () => {
      const { shelves, pages } = await window.cabinet.readRawCabinet();
      return [shelves, pages].map(rows => rows.map(row => row.id).sort());
    });
    const beforeCommit = await storedIds();
    await page.evaluate(() => {
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        const result = add.apply(this, args);
        if (this.name === "shelves") {
          IDBObjectStore.prototype.add = add;
          const stop = Array.from(document.querySelectorAll("button"))
            .find(el => el.textContent.trim() === "Stop");
          if (stop) {
            window.stoppedAtShelf = true;
            stop.click();
          }
        }
        return result;
      };
    });
    await input.setInputFiles(book);
    await page.waitForFunction(() => window.stoppedAtShelf);
    await button("Stop").waitFor({ state: "hidden" });
    await page.getByText("PDF import cancelled", { exact: true }).waitFor();
    assert.deepEqual(await storedIds(), beforeCommit);
    assert.deepEqual(errors, []);
    console.log("PASS cancellation during the shelf write rolled back both shelf and pages.");
    await input.setInputFiles(book);
    await page
      .getByText(/2 pages saved/)
      .first()
      .waitFor();
    await page.reload();
    await button("Cabinet backup").click();
    await page.getByText("Original PDFs (1)").click();
    const [pdfDownload] = await Promise.all([
      page.waitForEvent("download"),
      button("Save original PDF").click(),
    ]);
    assert.deepEqual(await readFile(await pdfDownload.path()), book.buffer);
    await button("Close").click();
    await input.setInputFiles(book);
    await page
      .getByText(/2 skipped/)
      .first()
      .waitFor();
    await input.setInputFiles({ ...book, buffer: Buffer.from("invalid") });
    await page
      .getByText(/Invalid PDF header/)
      .first()
      .waitFor();
    const long = await PDFDocument.create();
    for (let n = 0; n < 301; n++) long.addPage([400, 600]);
    await input.setInputFiles({ ...book, buffer: Buffer.from(await long.save()) });
    await page
      .getByText(/1–300 pages/)
      .first()
      .waitFor();
    long.removePage(300);
    // Withhold a real worker request. Stop must settle without a response
    // and release the next import in both page and text extraction phases.
    for (const action of ["GetPage", "GetTextContent"]) {
      await page.evaluate((action) => {
        window.pagePending = false;
        const send = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (message, ...args) {
          if (message?.action === action) {
            Worker.prototype.postMessage = send;
            window.pagePending = true;
            return;
          }
          return send.call(this, message, ...args);
        };
      }, action);
      await input.setInputFiles({ ...book, buffer: Buffer.from(await long.save()) });
      await page.waitForFunction(() => window.pagePending);
      await button("Stop").click();
      await page.locator("p").filter({ hasText: /^PDF import cancelled$/ }).waitFor();
      await button("Stop").waitFor({ state: "hidden" });
      console.log("PASS cancellation while awaiting PDF worker", action);
    }
    await input.setInputFiles({ ...book, buffer: Buffer.from(await long.save()) });
    await page
      .getByText(/Rendering PDF page/)
      .first()
      .waitFor();
    await button("Stop").click();
    await page.locator("p").filter({ hasText: /^PDF import cancelled$/ }).waitFor();
    assert.deepEqual(await imported(), [
      [320, 480, 255, 0, 0, 255, createHash("sha256").update(book.buffer).digest("hex")],
      [600, 240, 0, 0, 255, 255, null],
    ]);
    await button("Cabinet backup").click();
    const [copy] = await Promise.all([
      page.waitForEvent("download"),
      button("Download backup").click(),
    ]);
    await button("Close").click();
    const restored = await freshPage();
    const control = (name) => restored.getByRole("button", { name, exact: true });
    await control("Cabinet backup").click();
    await restored.locator("input[accept='.vitrine']").setInputFiles(await copy.path());
    await control("Restore into empty cabinet").click();
    await restored.locator(".vt-volume").first().waitFor();
    assert.deepEqual(await imported(restored), await imported());
    await control("Cabinet backup").click();
    await restored.getByText("Original PDFs (1)").click();
    const [restoredPDF] = await Promise.all([
      restored.waitForEvent("download"),
      control("Save original PDF").click(),
    ]);
    assert.deepEqual(await readFile(await restoredPDF.path()), book.buffer);
    // After preflight, queue a real deletion from a second connection just
    // before the transfer's write transaction. Only the owner may survive.
    const race = await restored.evaluate(async () => {
      const { getCabinetSnapshot, removePieces } = window.cabinet;
      const pages = getCabinetSnapshot().pieces.filter((p) => p.tags.includes("PDF render"));
      const owner = pages.find((p) => p.pdfSource);
      const recipient = pages.find((p) => !p.pdfSource);
      const other = await new Promise((resolve, reject) => {
        const open = indexedDB.open("vitrine");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      let committed = false;
      const begin = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (stores, mode, ...options) {
        if (this.name === "vitrine" && stores === "pieces" && mode === "readwrite") {
          IDBDatabase.prototype.transaction = begin;
          const tx = other.transaction("pieces", "readwrite");
          tx.objectStore("pieces").delete(recipient.id);
          tx.oncomplete = () => { committed = true; };
        }
        return begin.call(this, stores, mode, ...options);
      };
      try {
        await removePieces([owner.id]);
        return { committed, rejected: false };
      } catch {
        return { committed, rejected: true };
      } finally {
        IDBDatabase.prototype.transaction = begin;
        other.close();
      }
    });
    assert.deepEqual(race, { committed: true, rejected: true });
    await restored.reload();
    assert.deepEqual(await imported(restored), [(await imported())[0]]);
    console.log("PASS concurrent removal of PDF recipient retained the original owner after reload.");
    // A held page can own the last copy of a PDF.
    const heldImageDigest = await restored.evaluate(async () => {
      const { getCabinetSnapshot, removePieces, pieceBlob } = window.cabinet;
      const owner = getCabinetSnapshot().pieces.find((p) => p.pdfSource);
      const copy = async (blob) => new Blob([await blob.arrayBuffer()], { type: blob.type });
      const input = {
        ...owner,
        blob: await copy(pieceBlob(owner.id)),
        pdfSource: { ...owner.pdfSource, blob: await copy(owner.pdfSource.blob) },
        imageRevision: "held-repair",
        imageHistory: [{
          revision: "held-repair", width: 1, height: 1, bytes: 5, mime: "image/png",
          blob: new Blob(["prior"], { type: "image/png" }),
        }],
      };
      await window.journal.holdPage({ id: "held-pdf", input, rowKey: "review", reason: "Review" });
      await removePieces([owner.id]);
      return owner.sourceDigest;
    });
    await restored.reload();
    await restored.getByText("Held for review (1)", { exact: true }).waitFor();
    await control("Cabinet backup").click();
    await restored.getByText("Original PDFs (1)").click();
    await restored.getByRole("dialog").getByText("Held for review", { exact: true }).waitFor();
    const [heldFile] = await Promise.all([
      restored.waitForEvent("download"),
      control("Save original PDF").click(),
    ]);
    assert.deepEqual(await readFile(await heldFile.path()), book.buffer);
    assert.deepEqual(await imported(restored), []);
    assert.deepEqual(await restored.evaluate(async () =>
      (await window.journal.readImportArchive()).quarantine.map((row) => row.id)), ["held-pdf"]);
    console.log("PASS held-only PDF downloaded byte for byte without releasing the page.");
    await control("Close").click();
    // A new render can occupy the same address without owning the held
    // bytes, repair history or attached PDF. Do not release on URL alone.
    await restored.evaluate(async (png) => {
      const { input } = (await window.journal.readImportArchive()).quarantine[0];
      await window.cabinet.addPiece({
        ...input, title: "Different render", width: 1, height: 1,
        blob: new Blob([new Uint8Array(png)], {type:"image/png"}),
        pdfSource: undefined, imageHistory: undefined, imageRevision: undefined,
        pageText: undefined, sourceDigest: undefined,
      });
    }, Array.from(bytes));
    await restored.getByText("Held for review (1)", { exact: true }).click();
    await control("Restore").click();
    await restored.waitForFunction(() => window.notices().some((text) =>
      /already uses this address/.test(text)));
    await restored.reload();
    await restored.waitForFunction(() => window.cabinet.getCabinetSnapshot().ready);
    const conflict = await restored.evaluate(async () => {
      const [held] = (await window.journal.readImportArchive()).quarantine;
      const saved = window.cabinet.getCabinetSnapshot().pieces.find(p => p.title === "Different render");
      return {
        saved: Array.from(new Uint8Array(await window.cabinet.pieceBlob(saved.id).arrayBuffer())),
        held: held?.id,
        history: await held?.input.imageHistory[0].blob.text(),
        pdf: held && Array.from(new Uint8Array(await held.input.pdfSource.blob.arrayBuffer())),
      };
    });
    assert.equal(conflict.held, "held-pdf");
    assert.deepEqual(conflict.saved, Array.from(bytes));
    assert.equal(conflict.history, "prior");
    assert.deepEqual(conflict.pdf, Array.from(book.buffer));
    await restored.evaluate(async () => {
      const c = window.cabinet;
      const saved = c.getCabinetSnapshot().pieces.find(p => p.title === "Different render");
      const shelf = await c.addShelf("Other edition");
      await c.movePieces([saved.id], shelf.id);
    });
    await restored.getByText("Held for review (1)", { exact: true }).click();
    await control("Restore").click();
    await restored.getByText("Held for review (1)", { exact: true }).waitFor({ state: "hidden" });
    await restored.reload();
    await restored.waitForFunction(() => window.cabinet.getCabinetSnapshot().ready);
    const retry = await restored.evaluate(async () => {
      const { pieces } = window.cabinet.getCabinetSnapshot();
      const owner = pieces.find((p) => p.pdfSource);
      const moved = pieces.find((p) => p.title === "Different render");
      const image = async (piece) =>
        Array.from(new Uint8Array(await window.cabinet.pieceBlob(piece.id).arrayBuffer()));
      return {
        held: (await window.journal.readImportArchive()).quarantine.length,
        revision: owner.imageRevision,
        history: await owner.imageHistory[0].blob.text(),
        moved: await image(moved),
        restored: await image(owner),
        pdf: Array.from(new Uint8Array(await owner.pdfSource.blob.arrayBuffer())),
      };
    });
    assert.equal(retry.held, 0);
    assert.equal(retry.revision, "held-repair");
    assert.equal(retry.history, "prior");
    assert.deepEqual(retry.moved, Array.from(bytes));
    assert.equal(createHash("sha256").update(Buffer.from(retry.restored)).digest("hex"), heldImageDigest);
    assert.deepEqual(retry.pdf, Array.from(book.buffer));
    console.log("PASS duplicate URL kept both versions, held history and PDF. Retry after moving succeeded.");
    // Repair a formerly held render, then undo. Each storage transition
    // must preserve the earlier history and the independently attached PDF.
    for (const step of ["move", "replace", "undo"]) {
      await restored.evaluate(async ({ step, png }) => {
        const c = window.cabinet;
        const owner = c.getCabinetSnapshot().pieces.find((p) => p.pdfSource);
        if (step === "move") {
          const shelf = await c.addShelf("Repaired edition");
          await c.movePieces([owner.id], shelf.id);
        } else if (step === "replace") {
          const file = new File([new Uint8Array(png)], "repair.png", { type: "image/png" });
          await c.replaceDamagedImage(owner, owner.sourceDigest, file);
        } else {
          await c.undoImageReplacement(owner);
        }
      }, { step, png: Array.from(bytes) });
      await restored.reload();
      await restored.waitForFunction(() => window.cabinet.getCabinetSnapshot().ready);
      const state = await restored.evaluate(async () => {
        const c = window.cabinet;
        const { pieces, shelves } = c.getCabinetSnapshot();
        const owner = pieces.find((p) => p.pdfSource);
        const read = async (blob) => Array.from(new Uint8Array(await blob.arrayBuffer()));
        return {
          shelf: shelves.find((s) => s.id === owner.shelfId).name,
          current: await read(c.pieceBlob(owner.id)),
          history: await Promise.all(owner.imageHistory.map((item) => read(item.blob))),
          pdf: await read(owner.pdfSource.blob),
        };
      });
      assert.equal(state.shelf, "Repaired edition");
      assert.deepEqual(state.current, step === "replace" ? Array.from(bytes) : retry.restored);
      const history = [Array.from(Buffer.from("prior"))];
      if (step === "replace") history.push(retry.restored);
      assert.deepEqual(state.history, history);
      assert.deepEqual(state.pdf, Array.from(book.buffer));
      console.log("PASS formerly held page kept exact image, earlier history and PDF after", step);
    }
    await restored.close();
    console.log(
      "PASS fresh-profile restore retained PDF pixels, text coordinates and exact original PDF bytes.",
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS offline PDF import, rendered pixels, dimensions, duplicate rejection, bad header and original PDF byte readback after reload.",
    );

    for (let cycle = 1; cycle <= cycles; cycle++) {
      if (cycle > 1) {
        await input.setInputFiles(book);
        await page.getByText(/2 pages saved/).first().waitFor();
        await page.reload();
        await page.waitForFunction(() => window.cabinet.getCabinetSnapshot().ready);
      }
      const ownership = await page.evaluate(async () => {
        const { getCabinetSnapshot, pieceBlob, removePieces, restorePieces } = window.cabinet;
        const pages = () => getCabinetSnapshot().pieces.filter((p) => p.tags.includes("PDF render"));
        const first = pages().find((p) => p.pdfSource);
        const row = { piece: first, blob: pieceBlob(first.id) };
        const state = () => [pages().length, pages().filter((p) => p.pdfSource).length];
        const states = [];
        let forcedAbort = false;
        const update = IDBCursor.prototype.update;
        IDBCursor.prototype.update = function (...args) {
          const result = update.apply(this, args);
          this.source.transaction.abort();
          forcedAbort = true;
          return result;
        };
        try {
          await removePieces([first.id]);
          throw Error("Expected abort");
        } catch (error) {
          if (!forcedAbort || error.message === "Expected abort") throw error;
        } finally {
          IDBCursor.prototype.update = update;
        }
        states.push(state());
        await removePieces([first.id]);
        states.push(state());
        await restorePieces([row]);
        states.push(state());
        await removePieces([first.id]);
        states.push(state());
        return states;
      });
      assert.deepEqual(ownership, [
        [2, 1],
        [1, 1],
        [2, 1],
        [1, 1],
      ]);
      await page.reload();
      await button("Cabinet backup").click();
      await page.getByText("Original PDFs (1)").click();
      assert.deepEqual(await imported(), [
        [600, 240, 0, 0, 255, 255, createHash("sha256").update(book.buffer).digest("hex")],
      ]);
      const [retained] = await Promise.all([
        page.waitForEvent("download"),
        button("Save original PDF").click(),
      ]);
      assert.deepEqual(await readFile(await retained.path()), book.buffer);
      await button("Close").click();
      await page.evaluate(async () => {
        const c = window.cabinet;
        await c.removePieces(
          c
            .getCabinetSnapshot()
            .pieces.filter((p) => p.tags.includes("PDF render"))
            .map((p) => p.id),
        );
      });
      await page.reload();
      await button("Cabinet backup").click();
      assert.equal(await page.getByText(/Original PDFs/).count(), 0);
      await button("Close").click();
      console.log(
        "PASS PDF original transfer abort, deletion, undo, byte-exact reload and final removal.",
        cycle + "/" + cycles,
      );
    }
    const { ZipWriter, BlobReader } = await import("@zip.js/zip.js/lib/zip-core-custom.js");
    const { createWriteStream } = await import("node:fs");
    const { Writable } = await import("node:stream");
    const { stat, statfs } = await import("node:fs/promises");
    const zipPath = join(dir, "Longbook.zip");
    const large = process.argv.includes("--large");
    const { bsize, bavail } = await statfs(dir);
    if (large && bsize * bavail < 6 * 1024 ** 3) throw Error("Need 6 GiB free");
    const sparse = process.argv.includes("--sparse");
    if (sparse) {
      assert(!large, "Choose --sparse or --large");
      const report = execFileSync(process.env.PYTHON || "python3", [join(root, "scripts/sparse-book.py"), zipPath], {
        input: bytes, encoding: "utf8",
      });
      console.log("Sparse ZIP64", JSON.parse(report));
    } else {
      const writer = new ZipWriter(Writable.toWeb(createWriteStream(zipPath, { flags: "wx" })), {
        level: 0,
        zip64: true,
        useWebWorkers: false,
        bufferedWrite: false,
      });
      await writer.add("Chapter 1/1.png", new BlobReader(new Blob([bytes])));
      if (large) {
        const padding = new Blob([new Uint8Array(4 * 1024 * 1024)]);
        for (let i = 0; i < 1024; i++)
          await writer.add("other/" + i + ".bin", new BlobReader(padding));
      }
      await writer.add("Chapter 2/2.png", new BlobReader(new Blob([bytes])));
      await writer.close();
    }
    const { size } = await stat(zipPath);
    if (large || sparse) assert.ok(size > 2 ** 32);
    if (!(await button("Large ZIP").isVisible())) await button("Add titles").click();
    const selectZip = async () => {
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser"),
        button("Large ZIP").press("Enter"),
      ]);
      await picker.setFiles(zipPath);
    };
    const panel = page.getByRole("dialog");
    // Directory inspection starts with a bounded, unnamed tail slice.
    await pauseRead(undefined, Math.min(size, 65633));
    await selectZip();
    await page.waitForFunction(() => window.pendingRead);
    await panel.getByText("Reading archive directory…").waitFor();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => window.pendingRead.aborted));
    await page.waitForFunction((el) => document.activeElement === el, await button("Large ZIP").elementHandle());
    assert.deepEqual(await bookRows("archive"), []);
    const start = performance.now();
    await selectZip();
    await page.setViewportSize({ width: 320, height: 480 });
    await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    const firstChapter = panel.getByRole("checkbox").first();
    await firstChapter.press("Space");
    assert.equal(await firstChapter.isChecked(), false);
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.evaluate(() => window.pendingRead.release());
    assert.equal(await panel.getByRole("alert").count(), 0);
    console.log("PASS ZIP directory cancellation and late error after reopening.");
    await button("Preview Longbook/Chapter 2").press("Enter");
    await panel.getByAltText("Preview of 2.png").waitFor();
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await button("Import selected").press("Enter");
    await button("Done").waitFor();
    assert(await button("Done").evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Enter");
    await page.waitForFunction((el) => document.activeElement === el, await button("Large ZIP").elementHandle());
    await page.reload();
    const selected = await bookRows("archive");
    assert.equal(selected.length, 1);
    assert.equal(selected[0].name, "Longbook/Chapter 2/2.png");
    assert.deepEqual(selected[0].bytes, Array.from(bytes));
    assert.equal(selected[0].digest, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(errors, []);
    console.log("PASS ZIP64 picker, selected last chapter only, preview, reload and exact bytes.", {
      size,
      ms: Math.round(performance.now() - start),
    });
  }
  await checkBooks();
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
