// Unified Electron main process for Vitrine Desktop.
// Serves the built web UI over loopback HTTP with strict isolation and
// bridges direct-to-disk library, folder watch, copy queue, backup, and
// offline reader actions without exposing raw filesystem paths to the renderer.
import { app, BrowserWindow, dialog, ipcMain, Notification } from "electron";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, opendir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkCatalogDestination,
  openLocalLibrary,
  pinCatalog,
  selectionPaths,
} from "../src/desktop/local-library.ts";
import { runQueuedCopies } from "../src/desktop/copy-worker.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";
import { previewTransfer } from "../src/desktop/transfer.ts";
import { watchFolder } from "../src/desktop/watch-folder.ts";
import { MAX_ENTRIES, natural, picture } from "../src/lib/book-import.ts";

const testConfig = process.env.VITRINE_DESKTOP_TEST_CONFIG
  ? JSON.parse(process.env.VITRINE_DESKTOP_TEST_CONFIG)
  : null;
delete process.env.VITRINE_DESKTOP_TEST_CONFIG;
const headless = Boolean(testConfig?.headless);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".gz": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

let server;
let appOrigin = "";
let mainWindow = null;
let readerWindow = null;
let readerBook = null;
let readerState = null;

let catalogDir = "";
let sourceDir = "";
let activeWatch = null;
let copyAbort = null;
let quitting = false;

app.disableHardwareAcceleration();

function safeLabel(dir) {
  return dir ? basename(dir) || dir : "";
}

function sendStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("desktop:status", payload);
  }
}

function notifyDesktop(title, body) {
  if (headless) return;
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body, silent: true }).show();
    }
  } catch {
    // Notification failures must never break library operations.
  }
}

function pinDirectory(input) {
  const root = realpathSync.native(input);
  const info = lstatSync(root, { bigint: true });
  if (!info.isDirectory()) throw Error("Choose an existing folder.");
  return { root, dev: info.dev, ino: info.ino };
}

async function readStats(dir = catalogDir) {
  if (!dir) return null;
  if (!existsSync(join(dir, "catalog.sqlite"))) {
    return { pages: 0, managed: 0, references: 0, pendingJobs: 0, pendingPages: 0 };
  }
  const db = await openLocalLibrary(dir);
  try {
    const rows = db.list(MAX_ENTRIES + 1);
    const pending = db.pendingCopies();
    return {
      pages: rows.length,
      managed: rows.filter((row) => row.mode === "copy").length,
      references: rows.filter((row) => row.mode === "reference").length,
      pendingJobs: pending.length,
      pendingPages: pending.reduce((sum, row) => sum + Number(row.pages), 0),
    };
  } finally {
    db.close();
  }
}

async function stateInfo() {
  const stats = catalogDir ? await readStats().catch(() => null) : null;
  return {
    catalogName: safeLabel(catalogDir),
    sourceName: safeLabel(sourceDir),
    watching: Boolean(activeWatch),
    copying: Boolean(copyAbort),
    readerOpen: Boolean(readerWindow && !readerWindow.isDestroyed()),
    stats,
  };
}

async function collectImages(root) {
  const dirs = [""];
  const files = [];
  let visited = 0;
  for (const prefix of dirs) {
    const folder = prefix ? join(root, prefix) : root;
    for await (const entry of await opendir(folder)) {
      if (++visited > MAX_ENTRIES * 4) throw Error("Source folder has too many entries.");
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (entry.name.includes("\uFFFD")) throw Error("Rename unreadable filenames before importing.");
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (dirs.length >= 256) throw Error("Import at most 256 folders at a time.");
        dirs.push(rel);
      } else if (entry.isFile() && picture.test(entry.name)) {
        if (files.length >= MAX_ENTRIES) throw Error("Import at most 4,096 images at a time.");
        files.push(rel);
      }
    }
  }
  files.sort(natural.compare);
  selectionPaths(files);
  return files;
}

async function stopWatch() {
  const current = activeWatch;
  activeWatch = null;
  if (current) await current.close().catch(() => {});
}

async function closeReader() {
  const win = readerWindow;
  readerWindow = null;
  const book = readerBook;
  readerBook = null;
  readerState = null;
  if (win && !win.isDestroyed()) win.destroy();
  try {
    book?.close();
  } catch {
    // Already closed.
  }
}

async function pickFolder(title, testPath) {
  if (testPath) return testPath;
  const result = await dialog.showOpenDialog(mainWindow, {
    title,
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
}

function seriesTitleFromCatalog(dir) {
  const raw = basename(dir).replace(/[\\/:\0]/g, "-").trim().slice(0, 40);
  if (!raw || raw.startsWith(".") || raw.toLowerCase() === "unsorted") return "Vitrine Library";
  return raw;
}

async function startStaticServer(webDir) {
  const root = await realpath(webDir);
  const srv = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405).end();
        return;
      }
      const pathname = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
      const candidate = join(root, pathname.replace(/^\/+/, ""));
      const rel = relative(root, candidate);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
        res.writeHead(403).end();
        return;
      }
      const info = await lstat(candidate);
      if (!info.isFile()) {
        res.writeHead(404).end();
        return;
      }
      const body = await readFile(candidate);
      const type = MIME[extname(candidate).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404).end();
    }
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  appOrigin = `http://127.0.0.1:${addr.port}`;
  return srv;
}

function isMainSender(event) {
  return (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    event.senderFrame.url.startsWith(appOrigin)
  );
}

function registerIpc() {
  ipcMain.handle("desktop:info", (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    return stateInfo();
  });

  ipcMain.handle("desktop:pickCatalog", async (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    const picked = await pickFolder("Choose Vitrine catalog folder", testConfig?.catalog);
    if (!picked) return stateInfo();
    const resolved = await realpath(picked);
    checkCatalogDestination(resolved);
    if (existsSync(join(resolved, "catalog.sqlite"))) {
      const db = await openLocalLibrary(resolved);
      db.close();
    } else if (!(await lstat(resolved)).isDirectory()) {
      throw Error("Choose an existing catalog folder.");
    }
    await stopWatch();
    await closeReader();
    catalogDir = resolved;
    return stateInfo();
  });

  ipcMain.handle("desktop:pickSource", async (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    const picked = await pickFolder("Choose image source folder", testConfig?.source);
    if (!picked) return stateInfo();
    const resolved = await realpath(picked);
    const info = await lstat(resolved);
    if (!info.isDirectory()) throw Error("Choose an existing source folder.");
    sourceDir = resolved;
    return stateInfo();
  });

  ipcMain.handle("desktop:importFolder", async (event, mode) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    if (mode !== "copy" && mode !== "reference") throw Error("Invalid import mode.");
    if (!catalogDir || !sourceDir) throw Error("Choose both a catalog folder and a source folder first.");
    if (copyAbort) throw Error("A background copy is already running.");
    const files = await collectImages(sourceDir);
    if (!files.length) throw Error("No supported images found in that folder.");

    if (mode === "reference") {
      const db = await openLocalLibrary(catalogDir, sourceDir);
      try {
        await db.ingest(files, "reference");
      } finally {
        db.close();
      }
      const stats = await readStats();
      sendStatus({
        kind: "info",
        message: `Indexed ${files.length} image${files.length === 1 ? "" : "s"} in place.`,
        stats,
      });
      return stateInfo();
    }

    const sourcePin = pinDirectory(sourceDir);
    const db = await openLocalLibrary(catalogDir, sourceDir);
    try {
      await db.queueCopy(files);
    } finally {
      db.close();
    }
    const pin = pinCatalog(catalogDir);
    const controller = new AbortController();
    copyAbort = controller;
    sendStatus({ kind: "copy", message: `Copying ${files.length} image${files.length === 1 ? "" : "s"} to disk…` });
    try {
      const results = await runQueuedCopies(
        { directory: catalogDir, source: sourceDir, sourcePin, pin },
        controller.signal,
        (status) => {
          if (status.state === "preparing") {
            sendStatus({
              kind: "copy",
              message: `Preparing page ${status.pages} of ${status.total} (job ${status.job}/${status.jobs})…`,
            });
          }
        },
      );
      const saved = results.reduce((sum, row) => sum + (row.state === "saved" ? row.pages : 0), 0);
      const stats = await readStats();
      if (controller.signal.aborted) {
        sendStatus({ kind: "info", message: `Copy stopped. ${saved} saved; pending jobs kept.`, stats });
      } else {
        const msg = `Copied ${saved} image${saved === 1 ? "" : "s"} to disk. Verified offline.`;
        sendStatus({ kind: "success", message: msg, stats });
        notifyDesktop("Vitrine Desktop", msg);
      }
    } finally {
      copyAbort = null;
    }
    return stateInfo();
  });

  ipcMain.handle("desktop:stopCopy", (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    copyAbort?.abort();
    return stateInfo();
  });

  ipcMain.handle("desktop:startWatch", async (event, mode = "copy") => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    if (mode !== "copy" && mode !== "reference") throw Error("Invalid watch mode.");
    if (!catalogDir || !sourceDir) throw Error("Choose both a catalog folder and a source folder first.");
    await stopWatch();
    activeWatch = await watchFolder(
      catalogDir,
      sourceDir,
      mode,
      async (result) => {
        const stats = await readStats().catch(() => null);
        const message =
          result.saved > 0
            ? `Watch added ${result.saved} new image${result.saved === 1 ? "" : "s"}.`
            : result.missing.length > 0
              ? `Watch noted ${result.missing.length} missing source file${result.missing.length === 1 ? "" : "s"}.`
              : "Watch is up to date.";
        sendStatus({ kind: "watch", message, saved: result.saved, stats });
        if (result.saved > 0) notifyDesktop("Vitrine Desktop", message);
      },
      () => {
        sendStatus({ kind: "error", message: "Source watch stopped. Check the folder and restart watching." });
      },
      { tree: true },
    );
    sendStatus({ kind: "watch", message: "Watching source folder for new images." });
    return stateInfo();
  });

  ipcMain.handle("desktop:stopWatch", async (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    await stopWatch();
    sendStatus({ kind: "info", message: "Stopped watching source folder." });
    return stateInfo();
  });

  ipcMain.handle("desktop:verify", async (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    if (!catalogDir) throw Error("Choose a catalog folder first.");
    const db = await openLocalLibrary(catalogDir);
    let report;
    try {
      report = await db.verifyCopies();
    } finally {
      db.close();
    }
    const stats = await readStats();
    sendStatus({
      kind: report.missing || report.mismatched || report.unreadable ? "error" : "success",
      message: `${report.verified} verified, ${report.missing} missing, ${report.mismatched} mismatched, ${report.unreadable} unreadable.`,
      stats,
    });
    return { report, info: await stateInfo() };
  });

  ipcMain.handle("desktop:exportBackup", async (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    if (!catalogDir) throw Error("Choose a catalog folder first.");
    let target = testConfig?.exportFile ?? null;
    if (!target) {
      const save = await dialog.showSaveDialog(mainWindow, {
        title: "Export verified .vitrine backup",
        defaultPath: `${seriesTitleFromCatalog(catalogDir)}.vitrine`,
        filters: [{ name: "Vitrine backup", extensions: ["vitrine"] }],
      });
      if (save.canceled || !save.filePath) return { exported: false };
      target = save.filePath;
    }
    if (!/\.vitrine$/i.test(target)) target += ".vitrine";
    const db = await openLocalLibrary(catalogDir);
    let backup;
    try {
      backup = await previewTransfer(db, seriesTitleFromCatalog(catalogDir));
    } finally {
      db.close();
    }
    const temp = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(temp, Buffer.from(await backup.arrayBuffer()));
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    sendStatus({ kind: "success", message: `Exported verified backup (${basename(target)}).` });
    return { exported: true, fileName: basename(target), bytes: backup.size };
  });

  ipcMain.handle("desktop:openReader", async (event) => {
    if (!isMainSender(event)) throw Error("Unauthorized sender.");
    if (!catalogDir) throw Error("Choose a catalog folder first.");
    if (readerWindow && !readerWindow.isDestroyed()) {
      readerWindow.focus();
      return stateInfo();
    }
    const book = await openResumableBook(catalogDir);
    if (!book.pages.length) {
      book.close();
      throw Error("Import at least one image before opening the offline reader.");
    }
    const html = join(import.meta.dirname, "reader.html");
    const entry = pathToFileURL(html).href;
    const js = pathToFileURL(join(import.meta.dirname, "reader.js")).href;
    const allowed = new Set([entry, js]);
    const win = new BrowserWindow({
      width: 680,
      height: 820,
      show: !headless,
      autoHideMenuBar: true,
      title: "Vitrine · Offline reader",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        offscreen: headless,
        partition: "vitrine-offline-reader",
        preload: join(import.meta.dirname, "reader-preload.cjs"),
      },
    });
    win.removeMenu();
    readerBook = book;
    readerWindow = win;
    readerState = {
      entry,
      lastRead: 0,
      request: 0,
      readOnly: false,
      active: null,
    };
    const web = win.webContents;
    web.session.webRequest.onBeforeRequest((req, reply) =>
      reply({ cancel: !allowed.has(req.url) && !req.url.startsWith("blob:") }),
    );
    web.session.setPermissionRequestHandler((_web, _perm, respond) => respond(false));
    web.session.setPermissionCheckHandler(() => false);
    web.setWindowOpenHandler(() => ({ action: "deny" }));
    web.on("will-navigate", (ev) => ev.preventDefault());
    win.once("closed", () => {
      if (readerWindow === win) {
        readerState?.active?.abort();
        readerWindow = null;
        readerState = null;
        try {
          readerBook?.close();
        } catch {
          // Already closed.
        }
        readerBook = null;
      }
    });
    await win.loadFile(html);
    return stateInfo();
  });

  const isReaderSender = (event) =>
    readerWindow &&
    !readerWindow.isDestroyed() &&
    readerState &&
    event.sender === readerWindow.webContents &&
    event.senderFrame === readerWindow.webContents.mainFrame &&
    event.senderFrame.url === readerState.entry;

  ipcMain.on("reader:close", (event) => {
    if (isReaderSender(event)) readerWindow?.close();
  });
  ipcMain.on("reader:snapshot", (event) => {
    if (!isReaderSender(event) || !readerBook || !readerState) {
      event.returnValue = { pages: [], start: 1, readOnly: true };
      return;
    }
    readerState.request++;
    readerState.lastRead = 0;
    const saved = readerBook.resume();
    readerState.readOnly = saved.status === "unavailable";
    event.returnValue = {
      pages: readerBook.pages,
      readOnly: readerState.readOnly,
      start:
        saved.status === "ready"
          ? saved.ordinal
          : Math.max(1, readerBook.pages.findIndex((p) => !p.requiresSource) + 1),
    };
  });
  ipcMain.handle("reader:shown", (event, ordinal) => {
    if (
      !isReaderSender(event) ||
      !readerBook ||
      !readerState ||
      readerState.readOnly ||
      !readerState.lastRead ||
      ordinal !== readerState.lastRead
    )
      return false;
    readerState.lastRead = 0;
    try {
      readerBook.remember(ordinal);
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.on("reader:cancelRead", (event) => {
    if (isReaderSender(event)) readerState?.active?.abort();
  });
  ipcMain.handle("reader:readPage", async (event, ordinal) => {
    if (
      !isReaderSender(event) ||
      !readerBook ||
      !readerState ||
      readerState.active ||
      !Number.isSafeInteger(ordinal) ||
      ordinal < 1 ||
      ordinal > readerBook.pages.length ||
      readerBook.pages[ordinal - 1].requiresSource
    )
      return null;
    const turn = ++readerState.request;
    readerState.lastRead = 0;
    const active = new AbortController();
    readerState.active = active;
    try {
      const { bytes, mime } = await readerBook.read(ordinal, active.signal);
      if (active.signal.aborted || !readerState || readerState.request !== turn) return null;
      readerState.lastRead = ordinal;
      return { bytes: Uint8Array.from(bytes), mime };
    } catch {
      return null;
    } finally {
      if (readerState?.active === active) readerState.active = null;
    }
  });
}

async function shutdown() {
  if (quitting) return;
  quitting = true;
  copyAbort?.abort();
  await stopWatch();
  await closeReader();
  if (server) {
    server.close();
    server = undefined;
  }
}

async function start() {
  await app.whenReady();
  server = await startStaticServer(join(import.meta.dirname, "web"));
  registerIpc();
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 320,
    minHeight: 480,
    show: !headless,
    title: "Vitrine Desktop",
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: headless,
      preload: join(import.meta.dirname, "preload.cjs"),
    },
  });
  const web = mainWindow.webContents;
  web.session.webRequest.onBeforeRequest((req, reply) => {
    const ok =
      req.url.startsWith(appOrigin + "/") ||
      req.url === appOrigin ||
      req.url.startsWith("blob:") ||
      req.url.startsWith("data:");
    reply({ cancel: !ok });
  });
  web.session.setPermissionRequestHandler((_web, _perm, respond) => respond(false));
  web.session.setPermissionCheckHandler(() => false);
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  web.on("will-navigate", (event, url) => {
    if (!url.startsWith(appOrigin)) event.preventDefault();
  });
  mainWindow.once("closed", () => {
    mainWindow = null;
    void shutdown().finally(() => app.exit(0));
  });
  await mainWindow.loadURL(appOrigin + "/");

  if (testConfig?.driver) {
    const { runDesktopCheck } = await import(testConfig.driver);
    await runDesktopCheck({
      mainWindow,
      getReaderWindow: () => readerWindow,
      config: testConfig,
    });
    await shutdown();
    app.exit(0);
  }
}

app.on("before-quit", (event) => {
  if (!quitting) {
    event.preventDefault();
    void shutdown().finally(() => app.exit(0));
  }
});
app.on("window-all-closed", () => {
  if (!copyAbort) void shutdown().finally(() => app.exit(0));
});

start().catch((error) => {
  console.error("Vitrine Desktop failed to start:", error?.message ?? "unknown");
  void shutdown().finally(() => app.exit(1));
});
