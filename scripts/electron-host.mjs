// Bundled into a fresh temporary directory as CommonJS. Test only.
import assert from "node:assert/strict";
import { readTrial } from "./reader-trial-root.mjs";
import { fixtureCode } from "./electron-bundle.mjs";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { once } from "node:events";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";

// The launcher creates a new state directory outside the read-only bundle.
const state = process.env.VITRINE_ELECTRON_STATE;
assert.ok(state, "Launch through scripts/electron-reader.mjs.");
const source = join(state, "fixture-input");
const phase = process.env.VITRINE_ELECTRON_FIXTURE;
const trial = ["trial", "trial-first", "trial-resume"].includes(phase);
const manual = phase === "preview" || phase === "trial";
const session = trial || manual || phase === "proof";
const trialRoot = process.env.VITRINE_ELECTRON_TRIAL;
const trialId = process.env.VITRINE_ELECTRON_TRIAL_ID;
delete process.env.VITRINE_ELECTRON_TRIAL;
delete process.env.VITRINE_ELECTRON_TRIAL_ID;
const storage = join(
  trial ? trialRoot : state,
  phase === "initial" ? "fixture-catalog" : "recovered",
);
const receipt = join(state, "catalog-digest");

// Run the same bundled catalog code off the Electron main thread. The
// first worker exits after staging one object, before SQLite publication.
async function resumeJob() {
  const db = await openLocalLibrary(storage, source, "resume");
  try {
    const saved = await db.resumeCopy(workerData.id, undefined, (count) => {
      if (workerData.interrupt && count === 1) process.exit(37);
    });
    assert.equal(saved, 2);
  } finally {
    db.close();
  }
}

async function run({ app, BrowserWindow, ipcMain, nativeImage }) {
  const profile = join(state, "profile-" + phase);
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.disableHardwareAcceleration();
  await app.whenReady();
  if (trial) {
    const before = await readTrial(trialRoot);
    assert.equal(before.value, trialId);
    assert.equal(before.storage, storage);
    await verifyRecoverySnapshot(storage, before.digest);
    assert.deepEqual(await readTrial(trialRoot), before);
  } else if (session) await verifyRecoverySnapshot(storage, await readFile(receipt, "utf8"));
  if (phase === "restore") {
    const digest = await readFile(receipt, "utf8");
    assert.deepEqual(await verifyRecoverySnapshot(storage, digest), {
      revisions: 3,
      references: 1,
      queued: 0,
      objects: 2,
    });
  }
  // Native Linux bitmap pixels are BGRA.
  const png = (pixel) =>
    nativeImage.createFromBitmap(Buffer.from(pixel), { width: 1, height: 1 }).toPNG();
  const red = png([0, 0, 255, 255]);
  const blue = Buffer.concat([png([255, 0, 0, 255]), Buffer.alloc(256 * 1024)]);
  if (phase === "initial") {
    await mkdir(source);
    await mkdir(storage);
    await mkdir(join(source, "ch2"));
    await mkdir(join(source, "ch10"));
    await writeFile(join(source, "ch2/2.png"), red);
    await writeFile(join(source, "ch2/10.png"), blue);
    await writeFile(join(source, "ch10/1.png"), blue);
    let id;
    const writer = await openLocalLibrary(storage, source);
    try {
      id = await writer.queueCopy(["ch10/1.png", "ch2/2.png"]);
      await writer.ingest(["ch2/10.png"], "reference");
    } finally {
      writer.close();
    }
    for (const interrupt of [true, false]) {
      const worker = new Worker(__filename, { workerData: { id, interrupt } });
      const [code] = await once(worker, "exit");
      assert.equal(code, interrupt ? 37 : 0);
      const check = await openLocalLibrary(storage);
      try {
        assert.equal(check.list().length, interrupt ? 1 : 3);
        const inventory = await check.inventory();
        assert.equal(inventory.queued, interrupt ? 1 : 0);
        assert.equal(inventory.managed, interrupt ? 0 : 2);
        assert.equal(inventory.missing, 0);
        assert.equal(inventory.unreferenced, 0);
        assert.equal(inventory.staging, 0);
        assert.deepEqual(
          check.pendingCopies().map((row) => [row.id, row.pages]),
          interrupt ? [[id, 2]] : [],
        );
      } finally {
        check.close();
      }
    }
    await rm(source, { recursive: true });
  }
  async function checkCopies(damaged) {
    const catalog = await openLocalLibrary(storage);
    try {
      const report = await catalog.verifyCopies();
      assert.equal(report.mismatched, damaged);
      assert.equal(report.verified, 2 - damaged);
      assert.equal(report.unreadable + report.missing, 0);
    } finally {
      catalog.close();
    }
  }
  if (!session) await checkCopies(0);
  let book = await openResumableBook(storage);
  if (phase === "restore") assert.equal(book.resume().status, "none");
  if (phase === "reopen") assert.deepEqual(book.resume(), { status: "ready", ordinal: 3 });
  let window;
  try {
    window = new BrowserWindow({
      show: manual,
      autoHideMenuBar: session,
      width: 480,
      height: 660,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: !manual,
        backgroundThrottling: false,
        partition: "offline-reader-fixture",
        preload: join(__dirname, "preload.cjs"),
      },
    });
    const web = window.webContents;
    const url = (name) => pathToFileURL(join(__dirname, name)).href;
    const entry = url("index.html");
    const files = new Set([entry, url("reader.js")]);
    let denied = 0;
    web.session.webRequest.onBeforeRequest((request, reply) => {
      const cancel = !files.has(request.url);
      if (cancel) denied++;
      reply({ cancel });
    });
    web.session.setPermissionRequestHandler((_web, _permission, respond) => respond(false));
    web.session.setPermissionCheckHandler(() => false);
    web.setWindowOpenHandler(() => ({ action: "deny" }));
    web.on("will-navigate", (event) => event.preventDefault());
    const trusted = (event) =>
      !web.isDestroyed() &&
      event.sender === web &&
      event.senderFrame === web.mainFrame &&
      event.senderFrame?.url === entry;
    const closed = session ? once(window, "closed") : undefined;
    if (session) {
      window.removeMenu();
      ipcMain.on("closeReader", (event) => {
        if (trusted(event)) window.close();
      });
    }
    let snapshots = 0;
    const reads = [];
    let lastRead = 0;
    let lastPaint = 0;
    let request = 0;
    let readOnly = true;
    ipcMain.handle("shown", (event, ...args) => {
      if (!trusted(event) || readOnly || args.length !== 1 || !lastRead || args[0] !== lastRead)
        return false;
      lastRead = 0;
      try {
        book.remember(args[0]);
        lastPaint = args[0];
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.on("snapshot", (event, ...args) => {
      const allowed = trusted(event) && !args.length;
      if (!allowed) {
        event.returnValue = { pages: [], start: 1, readOnly: true };
        return;
      }
      snapshots++;
      request++;
      lastRead = 0;
      const saved = book.resume();
      readOnly = saved.status === "unavailable";
      event.returnValue = {
        pages: book.pages,
        readOnly,
        start:
          saved.status === "ready"
            ? saved.ordinal
            : session
              ? book.pages.findIndex((page) => !page.requiresSource) + 1
              : 1,
      };
    });
    // The renderer serializes page turns. Keep just one host read and
    // let its owner cancel it without exposing storage or IPC handles.
    let active;
    const cancelRead = () => active?.abort();
    web.once("destroyed", cancelRead);
    web.on("render-process-gone", cancelRead);
    ipcMain.on("cancelRead", (event, ...args) => {
      if (trusted(event) && !args.length) cancelRead();
    });
    ipcMain.handle("readPage", async (event, ...args) => {
      const [ordinal] = args;
      if (
        active ||
        !trusted(event) ||
        args.length !== 1 ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        ordinal > book.pages.length ||
        book.pages[ordinal - 1].requiresSource
      )
        return null;
      const turn = ++request;
      lastRead = 0;
      reads.push(ordinal);
      active = new AbortController();
      const { signal } = active;
      try {
        const { bytes, mime } = await book.read(ordinal, signal);
        if (signal.aborted || !trusted(event) || request !== turn) return null;
        lastRead = ordinal;
        return { bytes: Uint8Array.from(bytes), mime };
      } catch {
        return null;
      } finally {
        active = undefined;
      }
    });

    if (session && !book.pages.some((page) => !page.requiresSource))
      throw Error("No current managed pages.");
    // The automated turn is allowed only on a fresh trial with two managed pages.
    const first = book.pages.findIndex((page) => !page.requiresSource) + 1;
    const next = book.pages.findIndex((page, index) => index >= first && !page.requiresSource) + 1;
    if (phase === "trial-first" || phase === "trial-resume") {
      assert.ok(next);
      assert.deepEqual(
        book.resume(),
        phase === "trial-first" ? { status: "none" } : { status: "ready", ordinal: next },
      );
    }
    await window.loadURL(entry);
    const inspect = (code) => web.executeJavaScript(code);
    // Send input to the window without first targeting a DOM element.
    function key(keyCode, modifiers = []) {
      for (const type of ["keyDown", "keyUp"])
        web.sendInputEvent({ type, keyCode, modifiers });
    }
    async function keyboardHelp() {
      web.focus();
      const dialog = 'document.querySelector("dialog")';
      async function expectOpen(open) {
        const end = Date.now() + 5000;
        while (Date.now() < end) {
          if ((await inspect(dialog + ".open")) === open) return;
          await delay(20);
        }
        throw Error("Keyboard help did not respond.");
      }
      key("/", ["shift"]);
      await expectOpen(true);
      assert.match(await inspect(dialog + ".innerText"), trial ? /same trial/ : /discards your position/);
      key("Escape");
      await expectOpen(false);
      assert(await inspect('document.activeElement === document.querySelector("section")'));
    }
    assert.equal(
      await inspect('typeof require === "undefined" && typeof process === "undefined"'),
      true,
    );
    if (session) {
      if (!manual) {
        async function painted(ordinal) {
          const end = Date.now() + 15000;
          while (Date.now() < end) {
            if (
              lastPaint === ordinal &&
              book.resume().ordinal === ordinal &&
              (await inspect('!!document.querySelector("canvas")?.width'))
            )
              return;
            await delay(30);
          }
          throw Error("Managed page did not paint.");
        }
        const initial = phase === "trial-resume" ? next : first;
        await painted(initial);
        const linked = book.pages.findIndex((page) => page.requiresSource) + 1;
        if (linked) {
          assert.equal(await inspect(`window.readFixturePage(${linked})`), null);
          assert.equal(book.resume().ordinal, initial);
        }
        assert.deepEqual(reads, [initial]);
        await keyboardHelp();
        if (phase === "trial-first") {
          key("PageDown");
          await painted(next);
          assert.deepEqual(reads, [first, next]);
        }
        key("Escape");
      }
      await closed;
      assert.equal(denied, 0);
      console.log(trial ? "PASS Electron " + phase : "PASS Electron snapshot preview");
      return;
    }
    async function expectPage(label, pixel) {
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        const state = await inspect(`(() => {
          const canvas = document.querySelector("canvas");
          return { label: document.querySelector('[role="status"]')?.textContent || "",
            pixel: canvas && Array.from(canvas.getContext("2d").getImageData(0,0,1,1).data) };
        })()`);
        if (
          state.label.includes(label) &&
          !(label.startsWith("Chapter") && state.label.includes("unavailable"))
        ) {
          assert.deepEqual(state.pixel, pixel);
          return;
        }
        await delay(30);
      }
      throw Error("Timeout waiting for " + label);
    }
    const click = (name) =>
      inspect(`Array.from(document.querySelectorAll("button"))
      .find(button => button.textContent.trim() === ${JSON.stringify(name)}).click()`);
    if (phase === "reopen") {
      await expectPage("Chapter 2 · Page 1", [0, 0, 255, 255]);
      assert.deepEqual(reads, [3]);
      assert.equal(denied, 0);
      console.log(
        "PASS Electron new process resumed recovered copy at exact chapter and blue pixel.",
      );
      return;
    }
    await expectPage("Chapter 1 · Page 1", [255, 0, 0, 255]);
    if (phase === "initial") {
      await keyboardHelp();
      key("PageDown");
    } else await click("Next page");
    await expectPage("Chapter 2 · Page 1 Skipped 1", [0, 0, 255, 255]);
    async function expectBookmark(ordinal) {
      const end = Date.now() + 2000;
      while (Date.now() < end && book.resume().ordinal !== ordinal) await delay(20);
      assert.deepEqual(book.resume(), { status: "ready", ordinal });
    }
    await expectBookmark(3);
    if (phase === "restore") {
      assert.deepEqual(reads, [1, 3]);
      assert.equal(denied, 0);
      console.log(
        "PASS Electron moved snapshot verified offline, independent bookmark saved after linked gap.",
      );
      return;
    }
    book.close();
    book = await openResumableBook(storage);
    await window.loadURL(entry);
    await expectPage("Chapter 2 · Page 1", [0, 0, 255, 255]);
    await inspect("fixtureShown(1); fixtureShown(2); fixtureShown(-1); true");
    const object = join(storage, "objects", createHash("sha256").update(red).digest("hex"));
    await writeFile(object, blue);
    await checkCopies(1);
    await click("Previous page");
    await expectPage("Page unavailable", [0, 0, 0, 0]);
    await inspect("fixtureShown(1); true");
    await expectBookmark(3);
    assert.equal(await inspect("window.readFixturePage(1)"), null);
    assert.doesNotMatch(
      await inspect("document.body.innerText"),
      /fixture-catalog|objects|ch2|\.png/,
    );
    await writeFile(object, red);
    await checkCopies(0);
    await click("Retry page");
    await expectPage("Chapter 1 · Page 1", [255, 0, 0, 255]);
    await expectBookmark(1);
    const marker = join(storage, ".vitrine-resume-v1");
    await writeFile(marker, "broken");
    await click("Next page");
    await expectPage("Chapter 2 · Page 1", [0, 0, 255, 255]);
    for (let i = 0; i < 100 && !(await inspect('!!document.querySelector("[role=alert]")')); i++)
      await delay(20);
    assert.match(
      await inspect('document.querySelector("[role=alert]").textContent'),
      /could not be saved/,
    );
    await window.loadURL(entry);
    await expectPage("Chapter 1 · Page 1", [255, 0, 0, 255]);
    assert.match(
      await inspect('document.querySelector("[role=alert]").textContent'),
      /without saving/,
    );
    assert(await inspect('document.activeElement === document.querySelector("[role=alert]")'));
    assert.equal(await inspect("fixtureShown(1)"), false);
    assert.equal(await readFile(marker, "utf8"), "broken");
    assert.equal(snapshots, 3);
    // Only page locations cross the bridge. No filenames or catalog
    // details, even when the page is damaged or the caller passes junk.
    const exposed = await inspect(`(async () => ({
      pages: window.fixturePages,
      refused: await Promise.all([
        window.readFixturePage(), window.readFixturePage(-1), window.readFixturePage(0),
        window.readFixturePage(2), window.readFixturePage(4), window.readFixturePage(1.5),
        window.readFixturePage("1"), window.readFixturePage(1, 2)
      ])
    }))()`);
    assert.deepEqual(exposed.pages, [
      { chapter: 1, page: 1, requiresSource: false },
      { chapter: 1, page: 2, requiresSource: true },
      { chapter: 2, page: 1, requiresSource: false },
    ]);
    assert.deepEqual(exposed.refused, Array(8).fill(null));
    assert.deepEqual(reads, [1, 3, 3, 1, 1, 1, 3, 1]);
    // Pause after the first native chunk of a multi-chunk image. Changing
    // direction or closing must stop further reads and release the handle.
    const probe = await open(object, "r");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const readChunk = prototype.read;
    async function checkCancellation(action) {
      const read = book.read;
      const handles = [];
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const settled = Promise.withResolvers();
      book.read = async (ordinal, signal) => {
        book.read = read;
        prototype.read = async function (...args) {
          const chunk = await Reflect.apply(readChunk, this, args);
          if (args[0]?.length === blue.length) {
            handles.push(this);
            started.resolve(signal);
            await release.promise;
          }
          return chunk;
        };
        try {
          return await read(ordinal, signal);
        } finally {
          prototype.read = readChunk;
          settled.resolve();
        }
      };
      if (action === "Previous page") key("PageDown");
      else await click("Next page");
      const signal = await Promise.race([started.promise, settled.promise]);
      try {
        assert.ok(signal, "No native read observed");
        assert.equal(await inspect("window.readFixturePage(1)"), null);
        await inspect("window.cancelFixtureRead(1)");
        assert.equal(signal.aborted, false);
        await click(action);
        for (let n = 0; n < 100 && !signal.aborted; n++) await delay(10);
        assert.equal(signal.aborted, true, action + " left the host read active");
      } finally {
        release.resolve();
        await settled.promise;
      }
      assert.equal(handles.length, 1, action + " read beyond the first chunk");
      assert.equal(handles[0].fd, -1);
    }
    await checkCancellation("Previous page");
    await expectPage("Chapter 1 · Page 1", [255, 0, 0, 255]);
    await checkCancellation("Close preview");
    assert.equal(await inspect('document.querySelector("canvas") === null'), true);
    assert.deepEqual(reads, [1, 3, 3, 1, 1, 1, 3, 1, 3, 1, 3]);
    assert.equal(await readFile(marker, "utf8"), "broken");
    // A clean host should open the detached backup without the broken
    // progress marker, input drive or the original catalog.
    const live = await openLocalLibrary(storage);
    try {
      const { directory, catalogDigest } = await live.snapshot(state);
      await writeFile(receipt, catalogDigest, { flag: "wx" });
      await rename(directory, join(state, "recovered"));
    } finally {
      live.close();
    }
    assert.equal(denied, 0);
    console.log(
      "PASS Electron interrupted worker, object inventory and checksums, queue restart, offline pixels, chapter gap, exact resume after reopen, damage and retry, keyboard help and turns, unreadable progress preserved, isolated renderer, ordinal IPC and native read cancellation and handle release.",
    );
  } finally {
    ipcMain.removeAllListeners("closeReader");
    ipcMain.removeHandler("readPage");
    ipcMain.removeHandler("shown");
    ipcMain.removeAllListeners("snapshot");
    ipcMain.removeAllListeners("cancelRead");
    book.close();
    if (window && !window.isDestroyed()) window.destroy();
  }
}

if (isMainThread) {
  const electron = createRequire(__filename)("electron");
  run(electron).then(
    () => electron.app.exit(0),
    (error) => {
      console.error("Vitrine fixture failure", fixtureCode(error?.code));
      electron.app.exit(1);
    },
  );
} else {
  resumeJob().catch((error) => {
    console.error("Vitrine fixture failure", fixtureCode(error?.code));
    process.exitCode = 1;
  });
}
