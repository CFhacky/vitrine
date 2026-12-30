// Bundled into a fresh temporary directory as CommonJS. Test only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { once } from "node:events";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { openOfflineBook } from "../src/desktop/offline-book.ts";

const source = join(__dirname, "fixture-input");
const storage = join(__dirname, "fixture-catalog");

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
  const profile = join(__dirname, "profile");
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.disableHardwareAcceleration();
  await app.whenReady();
  await mkdir(source);
  await mkdir(storage);
  await mkdir(join(source, "ch2"));
  await mkdir(join(source, "ch10"));
  // Native Linux bitmap pixels are BGRA.
  const png = (pixel) =>
    nativeImage.createFromBitmap(Buffer.from(pixel), { width: 1, height: 1 }).toPNG();
  const red = png([0, 0, 255, 255]);
  const blue = Buffer.concat([png([255, 0, 0, 255]), Buffer.alloc(256 * 1024)]);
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
      assert.deepEqual(
        check.pendingCopies().map((row) => [row.id, row.pages]),
        interrupt ? [[id, 2]] : [],
      );
    } finally {
      check.close();
    }
  }
  await rm(source, { recursive: true });
  const book = await openOfflineBook(storage);
  let window;
  try {
    window = new BrowserWindow({
      show: false,
      width: 480,
      height: 660,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: true,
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
    let snapshots = 0;
    const reads = [];
    ipcMain.on("snapshot", (event, ...args) => {
      const allowed = trusted(event) && !args.length;
      if (allowed) snapshots++;
      event.returnValue = allowed ? book.pages : [];
    });
    let active;
    ipcMain.on("cancelPage", (event, ...args) => {
      if (trusted(event) && args.length === 1 && active && active.id === args[0])
        active.controller.abort();
    });
    ipcMain.handle("readPage", async (event, ...args) => {
      const [ordinal, id] = args;
      if (
        !trusted(event) ||
        active ||
        args.length !== 2 ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        ordinal > book.pages.length ||
        book.pages[ordinal - 1].requiresSource
      )
        return null;
      reads.push(ordinal);
      const controller = new AbortController();
      active = { id, controller };
      try {
        const { bytes, mime } = await book.read(ordinal, controller.signal);
        return trusted(event) ? { bytes: Uint8Array.from(bytes), mime } : null;
      } catch {
        return null;
      } finally {
        active = undefined;
      }
    });

    await window.loadURL(entry);
    const inspect = (code) => web.executeJavaScript(code);
    assert.equal(
      await inspect('typeof require === "undefined" && typeof process === "undefined"'),
      true,
    );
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
    await expectPage("Chapter 1 · Page 1", [255, 0, 0, 255]);
    await click("Next page");
    await expectPage("Chapter 2 · Page 1 Skipped 1", [0, 0, 255, 255]);
    const object = join(storage, "objects", createHash("sha256").update(red).digest("hex"));
    await writeFile(object, blue);
    await click("Previous page");
    await expectPage("Page unavailable", [0, 0, 0, 0]);
    await writeFile(object, red);
    await click("Retry page");
    await expectPage("Chapter 1 · Page 1", [255, 0, 0, 255]);
    assert.ok(snapshots > 0);
    // The page cannot submit a request ID or retrieve a linked page.
    assert.equal(await inspect("window.readFixturePage(1, 99)"), null);
    assert.equal(await inspect("window.readFixturePage(2)"), null);
    assert.deepEqual(reads, [1, 3, 1, 1]);

    // Pause a real native read after the first chunk. A turn back must
    // cancel the rest of the file, not just discard the rendered bitmap.
    const probe = await open(object, "r");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const read = prototype.read;
    const handles = [];
    const first = Promise.withResolvers();
    const cancelled = once(ipcMain, "cancelPage");
    try {
      prototype.read = async function (...args) {
        const result = await Reflect.apply(read, this, args);
        if (args[0]?.length === blue.length) {
          handles.push(this);
          if (handles.length === 1) {
            first.resolve();
            await Promise.race([cancelled, delay(3000)]);
          }
        }
        return result;
      };
      await click("Next page");
      await Promise.race([first.promise, delay(3000)]);
      assert.equal(handles.length, 1);
      // Reject overlapping reads and malformed cancellation messages.
      await inspect("window.cancelFixturePage(1)");
      assert.equal(await inspect("window.readFixturePage(1)"), null);
      assert.equal(active.controller.signal.aborted, false);
      await click("Previous page");
      await expectPage("Chapter 1 · Page 1 Skipped 1", [255, 0, 0, 255]);
      assert.equal(handles.length, 1, "Cancelled turn read beyond the first chunk");
      assert.equal(handles[0].fd, -1);
      assert.deepEqual(reads, [1, 3, 1, 1, 3, 1]);
    } finally {
      prototype.read = read;
    }
    assert.equal(denied, 0);
    console.log(
      "PASS Electron interrupted worker, queue restart, offline pixels, chapter gap, damage and retry, isolated renderer, ordinal IPC and native cancellation after one chunk.",
    );
  } finally {
    ipcMain.removeHandler("readPage");
    ipcMain.removeAllListeners("cancelPage");
    ipcMain.removeAllListeners("snapshot");
    book.close();
    window?.destroy();
  }
}

if (isMainThread) {
  const electron = createRequire(__filename)("electron");
  run(electron).then(
    () => electron.app.exit(0),
    (error) => {
      console.error("Electron fixture failed:", error.message);
      electron.app.exit(1);
    },
  );
} else {
  resumeJob().catch((error) => {
    console.error("Copy fixture failed:", error.message);
    process.exitCode = 1;
  });
}
