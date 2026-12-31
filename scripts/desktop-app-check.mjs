// End-to-end automated check for the unified Vitrine Desktop Electron app shell.
// Usage: node --experimental-strip-types scripts/desktop-app-check.mjs [electron.exe]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeBackup } from "../src/lib/backup.ts";
import { buildDesktopApp, findElectronExecutable } from "./desktop-app.mjs";
import { fixturePng } from "./fixture-png.mjs";

const electron = findElectronExecutable(process.argv[2]);
if (!electron) {
  console.error("Electron executable not found. Pass its absolute path as the first argument.");
  process.exit(2);
}

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const root = await mkdtemp(join(tmpdir(), "vitrine-desktop-app-"));
const appDir = join(root, "app");
const profileDir = join(root, "profile");
const catalogDir = join(root, "catalog");
const sourceDir = join(root, "source");
const chapterDir = join(sourceDir, "Chapter 1");
const exportFile = join(root, "desktop-export.vitrine");
const driverFile = join(root, "driver.mjs");

try {
  await mkdir(catalogDir, { recursive: true });
  await mkdir(chapterDir, { recursive: true });
  const img1 = fixturePng(1);
  const img2 = fixturePng(2);
  const img3 = fixturePng(3);
  await writeFile(join(chapterDir, "1.png"), img1);
  await writeFile(join(chapterDir, "2.png"), img2);

  await buildDesktopApp(appDir);

  await writeFile(
    driverFile,
    `
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(50);
  }
  throw Error("Timed out waiting for " + label);
}

export async function runDesktopCheck({ mainWindow, getReaderWindow, config }) {
  const web = mainWindow.webContents;
  const clickButton = (label) =>
    web.executeJavaScript(\`(() => {
      const btn = [...document.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === \${JSON.stringify(label)} || b.textContent.trim() === \${JSON.stringify(label)}
      );
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()\`);
  const bodyText = () => web.executeJavaScript("document.body.innerText");
  const statusText = () => web.executeJavaScript('document.querySelector("[role=dialog] [role=status]")?.textContent ?? ""');

  // 1. Confirm renderer sandboxing and bridge availability.
  const sandbox = await waitFor(
    () => web.executeJavaScript("Boolean(window.vitrineDesktop) && typeof process === 'undefined' && typeof require === 'undefined'"),
    "sandboxed vitrineDesktop bridge",
  );
  assert.equal(sandbox, true);

  // 2. Open Desktop library dialog and select catalog + source.
  assert.equal(await waitFor(() => clickButton("Desktop library"), "Desktop library button"), true);
  await waitFor(async () => (await bodyText()).includes("Desktop library"), "Desktop library dialog");
  assert.equal(await waitFor(() => clickButton("Choose catalog folder"), "Choose catalog folder"), true);
  await waitFor(async () => (await bodyText()).includes("Catalog: catalog"), "catalog selected");
  assert.equal(await waitFor(() => clickButton("Choose source folder"), "Choose source folder"), true);
  await waitFor(async () => (await bodyText()).includes("Source: source"), "source selected");

  // 3. Copy to disk and verify 2 managed copies.
  assert.equal(await waitFor(() => clickButton("Copy to disk"), "Copy to disk"), true);
  await waitFor(async () => (await statusText()).includes("Copied 2 images to disk"), "copy finished");
  await waitFor(async () => (await bodyText()).includes("2 pages · 2 managed copies"), "2 managed copies");
  console.log("PASS desktop copy imported 2 managed pages.");

  // 4. Verify originals.
  assert.equal(await waitFor(() => clickButton("Verify originals"), "Verify originals"), true);
  await waitFor(async () => (await statusText()).includes("2 verified, 0 missing, 0 mismatched, 0 unreadable"), "verify report");
  console.log("PASS desktop verify confirmed 2/2 intact.");

  // 5. Watch folder and pick up a 3rd page dynamically.
  assert.equal(await waitFor(() => clickButton("Watch folder"), "Watch folder"), true);
  await waitFor(async () => (await bodyText()).includes("Stop watching"), "watching state");
  await writeFile(join(config.chapterDir, "3.png"), Buffer.from(config.img3, "base64"));
  await waitFor(async () => (await bodyText()).includes("3 pages · 3 managed copies"), "watch added 3rd page", 15000);
  assert.equal(await waitFor(() => clickButton("Stop watching"), "Stop watching"), true);
  await waitFor(async () => (await bodyText()).includes("Stopped watching"), "stopped watching");
  console.log("PASS desktop watch detected and saved 3rd image.");

  // 6. Export verified .vitrine backup.
  assert.equal(await waitFor(() => clickButton("Export .vitrine backup"), "Export .vitrine backup"), true);
  await waitFor(async () => (await statusText()).includes("Exported verified backup"), "backup exported", 15000);
  console.log("PASS desktop exported verified .vitrine backup.");

  // 7. Open secondary offline reader window and confirm decoded non-blank pixels.
  assert.equal(await waitFor(() => clickButton("Open offline reader"), "Open offline reader"), true);
  const reader = await waitFor(() => {
    const win = getReaderWindow();
    return win && !win.isDestroyed() ? win : null;
  }, "offline reader window");
  const readerWeb = reader.webContents;
  const painted = await waitFor(
    () =>
      readerWeb.executeJavaScript(\`(() => {
        const c = document.querySelector("canvas");
        if (!c || c.width < 1 || c.height < 1) return false;
        const ctx = c.getContext("2d");
        const data = ctx.getImageData(0, 0, Math.min(8, c.width), Math.min(8, c.height)).data;
        return data.some((v, i) => i % 4 === 3 && v > 0) && typeof process === "undefined";
      })()\`).catch(() => false),
    "offline reader decoded canvas",
  );
  assert.equal(painted, true);
  reader.close();
  await waitFor(() => !getReaderWindow(), "offline reader closed");
  console.log("PASS desktop offline reader decoded page 1 and closed cleanly.");
}
`,
  );

  const env = {
    ...process.env,
    HOME: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_DATA_HOME: root,
    VITRINE_DESKTOP_TEST_CONFIG: JSON.stringify({
      headless: true,
      catalog: catalogDir,
      source: sourceDir,
      chapterDir,
      exportFile,
      img3: img3.toString("base64"),
      driver: pathToFileURL(driverFile).href,
    }),
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    electron,
    ["--disable-gpu", "--user-data-dir=" + profileDir, join(appDir, "main.mjs")],
    { cwd: root, env, stdio: "inherit" },
  );
  const [code] = await once(child, "close");
  assert.equal(code, 0, `Electron desktop app check exited with ${code}`);

  // Confirm the exported .vitrine backup decodes cleanly with all 3 SHA-256 digests.
  const backupBytes = await readFile(exportFile);
  const decoded = await decodeBackup(new Blob([backupBytes]));
  const expectedHashes = [sha(img1), sha(img2), sha(img3)].sort();
  const actualHashes = decoded.pages.map((p) => p.sourceDigest).sort();
  assert.deepEqual(actualHashes, expectedHashes);
  console.log("PASS exported .vitrine backup decoded with all 3 exact SHA-256 hashes.");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
