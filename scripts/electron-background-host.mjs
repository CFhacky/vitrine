// Temporary Electron main process. Only scripts/electron-background.mjs launches this fixture.
import { app, BrowserWindow, utilityProcess } from "electron";
import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const state = process.env.VITRINE_ELECTRON_STATE;
assert.ok(
  state && state === process.cwd() && import.meta.dirname === join(state, "..", "App"),
  "Use the disposable background launcher.",
);
const input = join(state, "試験 Pages");
const catalog = join(state, "catalog");
const cli = join(import.meta.dirname, "run.mjs");
let step = "stage";

async function run(action, onRow) {
  const args = action === "check" ? [action, catalog] : [action, input, catalog];
  const child = utilityProcess.fork(cli, args, { cwd: state, stdio: "pipe" });
  const exited = once(child, "exit");
  child.stderr.resume();
  let result;
  for await (const line of createInterface({ input: child.stdout })) {
    const row = JSON.parse(line);
    result = row;
    if (onRow) await onRow(row, child);
  }
  const [code] = await exited;
  return { code, result };
}

async function statusWindow() {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
      partition: "transfer-fixture",
    },
  });
  const web = window.webContents;
  const html = join(import.meta.dirname, "index.html");
  const allowed = pathToFileURL(html).href;
  web.session.webRequest.onBeforeRequest((request, reply) =>
    reply({ cancel: request.url !== allowed }),
  );
  web.session.setPermissionRequestHandler((_web, _permission, respond) => respond(false));
  web.session.setPermissionCheckHandler(() => false);
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  web.on("will-navigate", (event) => event.preventDefault());
  await window.loadFile(html);
  return window;
}

const complete = "Transfer complete. Available offline.";
const incomplete = "Could not confirm the transfer. Check your library.";

async function notify(window, transfer, check, expected) {
  // A zero exit or intact objects alone cannot confirm a particular transfer.
  // Only fixed status strings enter the renderer, never paths or CLI output.
  const saved =
    transfer.code === 0 &&
    transfer.result?.state === "finished" &&
    transfer.result.saved === 2 &&
    transfer.result.pendingPages === 0 &&
    transfer.result.pendingJobs === 0;
  const verified =
    check.code === 0 &&
    check.result?.state === "checked" &&
    check.result.pendingJobs === 0 &&
    check.result.pendingPages === 0 &&
    check.result.managedIntact === true &&
    check.result.verified === 2;
  const text = saved && verified ? complete : incomplete;
  const web = window.webContents;
  await web.executeJavaScript(
    `document.querySelector('[role=status]').textContent=${JSON.stringify(text)}`,
  );
  assert.equal(await web.executeJavaScript("document.body.innerText.trim()"), expected);
  assert.equal(
    await web.executeJavaScript("typeof process === 'undefined' && typeof require === 'undefined'"),
    true,
  );
}

async function exercise() {
  // Retain the host while a job is outstanding, even without an open window.
  app.on("window-all-closed", () => {});
  app.disableHardwareAcceleration();
  await app.whenReady();
  const window = await statusWindow();
  const staged = await run("stage");
  assert.deepEqual(staged, { code: 0, result: { state: "queued", pages: 2, ignored: 0 } });
  step = "pending";
  const page = join(input, "2.png");
  await rename(page, page + ".away");
  const blocked = await run("resume");
  assert.equal(blocked.code, 1);
  assert.equal(blocked.result.state, "finished");
  assert.equal(blocked.result.saved, 0);
  assert.equal(blocked.result.pendingPages, 2);
  await notify(window, blocked, await run("check"), incomplete);
  await rename(page + ".away", page);

  step = "interrupt";
  // Hold publication on the disposable catalog. Stop *only* this spawned
  // utility after both files are staged and before history can commit.
  const objects = join(catalog, "objects");
  let files;
  let interrupted;
  let completed;

  const gate = new DatabaseSync(join(catalog, "catalog.sqlite"));
  try {
    gate.exec("BEGIN IMMEDIATE");
    interrupted = await run("resume", (row, child) => {
      if (row.state === "preparing" && row.pages === 2) assert.ok(child.kill());
    });
    assert.equal(interrupted.result.state, "preparing");
    assert.equal(gate.prepare("SELECT count(*) AS n FROM history").get().n, 0);
    assert.equal(interrupted.result.pages, 2);
    gate.exec("ROLLBACK");
    const pending = await run("check");
    assert.equal(pending.code, 0);
    assert.equal(pending.result.pendingJobs, 1);
    assert.equal(pending.result.pendingPages, 2);
    assert.equal(pending.result.verified, 0);
    await notify(window, interrupted, pending, incomplete);
    files = await Promise.all(
      (await readdir(objects)).map(async (name) => {
        const path = join(objects, name);
        return { path, ino: (await lstat(path)).ino };
      }),
    );
    assert.equal(files.length, 2);

    step = "resume";
    // A fresh utility process can reuse the files, but it still has to
    // publish both revisions after the last renderer closes.
    gate.exec("BEGIN IMMEDIATE");
    completed = await run("resume", async (row) => {
      if (row.state === "preparing" && row.pages === row.total) {
        const renderer = window.webContents;
        const closed = once(window, "closed");
        window.close();
        await closed;
        assert.ok(renderer.isDestroyed());
        assert.equal(BrowserWindow.getAllWindows().length, 0);
        assert.equal(gate.prepare("SELECT count(*) AS n FROM history").get().n, 0);
        gate.exec("ROLLBACK");
      }
    });
    assert.ok(window.isDestroyed());
    assert.equal(completed.code, 0);
    assert.equal(completed.result.state, "finished");
    assert.equal(completed.result.saved, 2);
    assert.equal(completed.result.pendingPages, 0);
  } finally {
    gate.close();
  }
  step = "verify";
  await rename(input, input + "-away");
  for (const { path, ino } of files) assert.equal((await lstat(path)).ino, ino);
  // A successful worker exit must not mask a failed offline verification.
  const missing = files[0].path;
  const withheld = join(state, "withheld");
  await rename(missing, withheld);
  const damaged = await run("check");
  assert.equal(damaged.code, 1);
  assert.equal(damaged.result.missing, 1);
  assert.equal(damaged.result.managedIntact, false);
  await rename(withheld, missing);
  const check = await run("check");
  assert.equal(check.code, 0);
  assert.equal(check.result.pendingJobs, 0);
  assert.equal(check.result.managedIntact, true);
  assert.equal(check.result.verified, 2);
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  step = "notice";
  const reopened = await statusWindow();
  // A later healthy check cannot retroactively complete a stopped job.
  await notify(reopened, interrupted, check, incomplete);
  await notify(reopened, completed, damaged, incomplete);
  await notify(reopened, completed, check, complete);
  reopened.destroy();
}
exercise().then(
  () => {
    console.log("PASS background transfer");
    app.exit(0);
  },
  () => {
    console.error("Background check failed", step);
    app.exit(1);
  },
);
