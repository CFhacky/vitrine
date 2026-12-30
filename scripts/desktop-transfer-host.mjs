// Compiled alongside the existing copy worker. No paths enter the renderer.
import { app, BrowserWindow, ipcMain, Notification } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { runQueuedCopies } from "../src/desktop/copy-worker.ts";
import { checkTransferSelection } from "./desktop-transfer-selection.mjs";
import { checkTransferFocus } from "./desktop-transfer-focus.mjs";
import { transferNotice } from "./transfer-notice.mjs";

const selection = JSON.parse(process.env.VITRINE_TRANSFER_PLAN, (k, v) =>
  k === "dev" || k === "ino" ? BigInt(v) : v,
);
delete process.env.VITRINE_TRANSFER_PLAN;
const { input, directory, pin, option } = selection;
const checkingWindow = option === "--check-window";
const headless = option === "--headless" || option === "--check-stop" || checkingWindow;
const abort = new AbortController();
const { signal } = abort;
const stop = () => abort.abort();
let quitting = false;
let resolveQuit;
const quitRequest = new Promise((resolve) => {
  resolveQuit = resolve;
});
function quit() {
  quitting = true;
  resolveQuit();
  stop();
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
app.on("window-all-closed", () => {}); // Closing status leaves the worker running.
app.on("before-quit", (event) => {
  event.preventDefault();
  quit();
});
app.disableHardwareAcceleration();

async function inspect() {
  signal.throwIfAborted();
  checkTransferSelection(selection);
  const db = await openLocalLibrary(directory, undefined, "resume", undefined, pin);
  try {
    const rows = await db.verifyCopies(signal);
    const requests = db.pendingCopies();
    const pages = requests.reduce((n, row) => n + Number(row.pages), 0);
    const references = db.list().filter((row) => row.mode === "reference").length;
    return {
      state: "checked",
      ...rows,
      references,
      managedIntact: !rows.missing && !rows.mismatched && !rows.unreadable,
      pendingPages: pages,
      pending: pages,
      pendingJobs: requests.length,
      ids: requests.map((row) => String(row.id)),
    };
  } finally {
    db.close();
    checkTransferSelection(selection);
  }
}

async function run(view) {
  const report = (text) => {
    if (!view.isDestroyed() && !view.webContents.isDestroyed())
      view.webContents.send("status", text);
  };
  const before = await inspect();
  if (!before.managedIntact) return "incomplete";
  const jobs = await runQueuedCopies(
    { directory, source: input, sourcePin: selection.sourcePin, pin, expectedIds: before.ids },
    signal,
    (row) => {
      if (row.state === "preparing" && (row.pages === row.total || row.pages % 8 === 0))
        report(
          "Job " +
            row.job +
            " of " +
            row.jobs +
            " · " +
            row.pages +
            " of " +
            row.total +
            " pages prepared",
        );
    },
  );
  if (
    jobs.length !== before.ids.length ||
    jobs.some((row, index) => row.id !== before.ids[index] || row.state !== "saved")
  )
    return "incomplete";
  report("Verifying the saved images…");
  const after = await inspect();
  signal.throwIfAborted();
  return transferNotice(
    before,
    {
      state: "finished",
      pending: after.pendingJobs,
      pendingJobs: after.pendingJobs,
      pendingPages: after.pendingPages,
      jobs,
      saved: jobs.reduce((n, job) => n + job.pages, 0),
    },
    after,
  );
}

async function launch() {
  await app.whenReady();
  const html = join(import.meta.dirname, "index.html");
  const window = new BrowserWindow({
    width: checkingWindow ? 320 : 540,
    height: checkingWindow ? 250 : 390,
    minWidth: 320,
    minHeight: 250,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#172828",
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: headless,
      partition: "transfer",
    },
  });
  const web = window.webContents;
  web.session.webRequest.onBeforeRequest((req, reply) =>
    reply({ cancel: req.url !== pathToFileURL(html).href }),
  );
  web.session.setPermissionRequestHandler((_web, _permission, answer) => answer(false));
  web.session.setPermissionCheckHandler(() => false);
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  web.on("will-navigate", (event) => event.preventDefault());
  let finished = false;
  ipcMain.on("stop", (event) => {
    if (!web.isDestroyed() && event.sender === web && event.senderFrame === web.mainFrame) {
      if (finished) window.close();
      else stop();
    }
  });
  await window.loadFile(html);
  if (headless) {
    const ok = await web.executeJavaScript(
      "typeof process==='undefined' && typeof require==='undefined' && document.querySelector('button').textContent==='Stop transfer'",
    );
    if (!ok) throw Error();
    if (checkingWindow) {
      window.setContentSize(320, 250);
      await web.executeJavaScript('document.documentElement.style.fontSize="200%";true');
      web.focus();
    }
    if (option === "--check-stop") {
      const stopping = once(signal, "abort", { signal: AbortSignal.timeout(5000) });
      await web.executeJavaScript("document.querySelector('button').click()");
      await stopping;
      if (
        !(await web.executeJavaScript(
          "document.querySelector('button').disabled && document.activeElement === document.querySelector('[role=status]')",
        ))
      )
        throw Error();
      window.close();
      return "stop-confirmed";
    }
  } else window.show();
  const pending = run(window);
  if (headless && !checkingWindow) window.close();
  let verdict = await pending.catch(() => "incomplete");
  try {
    checkTransferSelection(selection);
  } catch {
    verdict = "incomplete";
  }
  if (option === "--notify" && verdict === "complete") {
    try {
      if (Notification.isSupported()) {
        const notice = new Notification({
          title: "Vitrine",
          body: "Transfer complete. Managed images verified.",
          silent: true,
        });
        const shown = Promise.race([once(notice, "show"), once(notice, "failed"), delay(2000)]);
        notice.show();
        await shown;
      }
    } catch {
      // Permission or desktop failure cannot change a published job.
    }
  }
  if (!window.isDestroyed() && !web.isDestroyed()) {
    const done = once(window, "closed");
    finished = true;
    web.send(
      "finished",
      signal.aborted
        ? "Transfer stopped. Check the catalog before resuming."
        : verdict === "complete"
          ? "Transfer complete. Managed images verified."
          : verdict === "unchanged"
            ? "No queued work. Managed images verified."
            : "Transfer unconfirmed. Check the input and staged catalog before retrying.",
    );
    if (checkingWindow) {
      await checkTransferFocus(web);
      process.stdout.write("controls-checked\n");
    }
    if (!quitting) await Promise.race([done, quitRequest]);
  }
  return verdict;
}

launch()
  .catch(() => "incomplete")
  .then((outcome) => {
    process.stdout.write(outcome + "\n", () => app.exit(outcome === "incomplete" ? 1 : 0));
  });
