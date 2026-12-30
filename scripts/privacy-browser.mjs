// Exercise the real developer server and TanStack entry in an empty profile.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { chromium } from "playwright";
import JSZip from "jszip";

const pkg = JSON.parse(await readFile("package.json", "utf8"));
assert.equal(pkg.scripts.dev, "vite dev --host 127.0.0.1 --port 8080");
// Worktrees may share installed dependencies. Keep the optimizer from
// invalidating a running server's client modules or using its warm cache.
const cacheDir = await mkdtemp(join(tmpdir(), "vitrine-privacy-"));
let browser, server;
try {
  server = await createServer({ cacheDir, server: { port: 0 }, logLevel: "error" });
  assert.equal(server.config.server.host, "127.0.0.1");
  assert.equal(server.config.preview.host, "127.0.0.1");
  await server.listen();
  const socket = server.httpServer.address();
  assert.equal(socket.address, "127.0.0.1");
  const origin = "http://localhost:" + socket.port;
  const preview = "http://127.0.0.1:" + socket.port;
  // Probe the actual cold entry and then the already running instance.
  // Keep Node's event loop free so Vite can serve both launcher probes.
  for (const flags of [["--wait"], []]) {
    await promisify(execFile)(process.execPath, [
      "scripts/start-check.mjs",
      String(socket.port),
      ...flags,
    ]);
  }
  browser = await chromium.launch({ channel: process.env.VITRINE_BROWSER || "chrome" });
  const context = await browser.newContext({ serviceWorkers: "block" });
  // Use an in-memory File so the name is independent of OS filename rules.
  const sample = "Été Cèdre?u=folio.invalid&n=Ñ#OrchidQ7";
  const entry = "ÉclairQ7?url=https%3A%2F%2Fleaf.invalid&tag=AzulQ7#fin.png";
  const markers = [
    "Été",
    "Cèdre",
    "folio.invalid",
    "OrchidQ7",
    "ÉclairQ7",
    "leaf.invalid",
    "AzulQ7",
  ]
    .flatMap((token) => [
      token,
      encodeURIComponent(token),
      encodeURIComponent(encodeURIComponent(token)),
    ])
    .map((token) => token.toLowerCase());
  const hasName = (value) => {
    const text = value.toString().normalize("NFC").toLowerCase();
    return markers.some((token) => text.includes(token));
  };
  assert.ok(hasName(encodeURIComponent("Cèdre")));
  assert.ok(hasName(Buffer.from(encodeURIComponent(encodeURIComponent("ÉclairQ7")))));
  const unexpected = [],
    errors = [];
  const local = new Set();
  let backingUp = false;
  let backupRequests = 0;
  let sockets = 0;
  const allowed = (target) => target === origin || (!backingUp && target === preview);
  await context.route(/^https?:/, async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (
      !allowed(url.origin) ||
      req.method() !== "GET" ||
      url.pathname.startsWith("/api/") ||
      hasName(req.url()) ||
      Object.values(await req.allHeaders()).some(hasName)
    ) {
      unexpected.push([req.method(), "unexpected request or filename"]);
      return route.abort();
    }
    if (backingUp) backupRequests++;
    local.add(url.pathname);
    return route.continue();
  });
  // Intercept before forwarding, including Vite's local HMR socket.
  await context.routeWebSocket(/.*/, (ws) => {
    const target = new URL(ws.url()).origin.replace(/^ws/, "http");
    if (!allowed(target) || hasName(ws.url())) {
      unexpected.push("unexpected websocket");
      return ws.close();
    }
    sockets++;
    const server = ws.connectToServer();
    ws.onMessage((payload) => {
      if (!allowed(target) || hasName(payload)) unexpected.push("unexpected websocket frame");
      else server.send(payload);
    });
  });
  const page = await context.newPage();
  const documents = [];
  page.on("response", (response) => {
    const type = response.request().resourceType();
    if (response.status() >= 400) errors.push("HTTP " + response.status() + " for " + type);
    if (type === "document") documents.push(new URL(response.url()).origin);
  });
  page.on("requestfailed", (request) => errors.push("Failed " + request.resourceType() + " request"));
  page.on("pageerror", (e) => errors.push(e.message));
  const response = await page.goto(origin, { timeout: 90000 });
  assert.equal(response.status(), 200);
  assert.equal(await page.title(), "Vitrine");
  // The trigger exists while the cabinet hydrates. Wait for storage to be
  // ready before checking the alternate origin for a missing title.
  const backup = page.getByRole("button", { name: "Cabinet backup", exact: true, disabled: false });
  await backup.waitFor({ timeout: 60000 });
  assert.ok(await page.evaluate(() => isSecureContext && !!navigator.locks));
  const zip = new JSZip();
  zip.file(
    entry,
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    { base64: true },
  );
  const input = page.locator('input[accept*=".cbz"]').first();
  await input.setInputFiles({
    name: sample + ".cbz",
    mimeType: "application/zip",
    buffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  const title = page.locator(".vt-volume strong");
  async function checkTitle() {
    await title.waitFor();
    assert.equal(await title.textContent(), sample);
    assert.equal(page.url(), origin + "/");
    assert.equal(await page.title(), "Vitrine");
  }
  await checkTitle();
  // Even on the same port, the alternate spelling must not expose the first cabinet.
  await page.evaluate(() => localStorage.setItem("vitrine-test-scope", "local"));
  await page.goto(preview);
  await backup.waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("vitrine-test-scope")), null);
  assert.equal(await title.count(), 0);
  await page.goto(origin);
  assert.equal(await page.evaluate(() => localStorage.getItem("vitrine-test-scope")), "local");
  await checkTitle();
  backingUp = true;
  await backup.click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download backup", exact: true }).click(),
  ]);
  assert.match(download.suggestedFilename(), /\.vitrine$/);
  assert.equal(hasName(download.suggestedFilename()), false);
  const url = new URL(download.url());
  assert.equal(url.protocol, "blob:");
  assert.equal(url.origin, origin);
  // Verify the generated file in place. Never restore over this cabinet.
  const file = await readFile(await download.path());
  const manifest = JSON.parse(file.subarray(68, 68 + file.readUInt32BE()).toString());
  const { pages } = JSON.parse(manifest.json);
  assert.equal(pages[0].notes, entry);
  const address = new URL(pages[0].imageUrl);
  assert.equal(address.protocol, "archive:");
  assert.equal(address.hostname, "local");
  assert.equal(address.search, "");
  assert.equal(address.hash, "");
  assert.equal(decodeURIComponent(address.pathname.split("/").at(-1)), entry);
  await page.locator("input[accept='.vitrine']").setInputFiles({
    name: download.suggestedFilename(),
    mimeType: "application/octet-stream",
    buffer: file,
  });
  await page.getByText(/Verified 1 pages? and 0 hidden images/).waitFor();
  await download.delete();
  assert.deepEqual(unexpected, []);
  assert.ok(sockets > 0, "Expected to observe Vite's local socket");
  assert.deepEqual(errors, []);
  // An optimizer reload can hide a failed first hydration behind a successful retry.
  assert.deepEqual(documents, [origin, preview, origin], "Unexpected reload during hydration");
  assert.deepEqual(await context.cookies(), []);
  console.log(
    "PASS cold and warm launcher checks, accented filenames and query separators retained locally through reload and backup,",
    local.size,
    "local GET paths,",
    sockets,
    "local sockets,",
    backupRequests,
    "local GETs during backup, no cookies or unexpected requests.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      await server?.close();
    } finally {
      await rm(cacheDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
