// Exercise the real developer server and TanStack entry in an empty profile.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "vite";
import { chromium } from "playwright";
import JSZip from "jszip";

const pkg = JSON.parse(await readFile("package.json", "utf8"));
assert.equal(pkg.scripts.dev, "vite dev --host 127.0.0.1 --port 8080");
const server = await createServer({ server: { port: 0 }, logLevel: "error" });
let browser;
try {
  assert.equal(server.config.server.host, "127.0.0.1");
  assert.equal(server.config.preview.host, "127.0.0.1");
  await server.listen();
  const socket = server.httpServer.address();
  assert.equal(socket.address, "127.0.0.1");
  const origin = "http://localhost:" + socket.port;
  const preview = "http://127.0.0.1:" + socket.port;
  browser = await chromium.launch({ channel: process.env.VITRINE_BROWSER || "chrome" });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const unexpected = [],
    errors = [];
  const local = new Set();
  await context.route(/^https?:/, (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (
      ![origin, preview].includes(url.origin) ||
      req.method() !== "GET" ||
      url.pathname.startsWith("/api/") ||
      req.url().includes("PrivateSample")
    ) {
      unexpected.push([req.method(), url.origin, url.pathname]);
      return route.abort();
    }
    local.add(url.pathname);
    return route.continue();
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("websocket", (ws) => {
    if (![origin, preview].some((o) => new URL(ws.url()).host === new URL(o).host))
      unexpected.push(["ws", ws.url()]);
  });
  const response = await page.goto(origin, { timeout: 90000 });
  assert.equal(response.status(), 200);
  const backup = page.getByRole("button", { name: "Cabinet backup", exact: true });
  await backup.waitFor({ timeout: 60000 });
  assert.ok(await page.evaluate(() => isSecureContext && !!navigator.locks));
  const zip = new JSZip();
  zip.file(
    "1.png",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    { base64: true },
  );
  const input = page.locator('input[accept*=".cbz"]').first();
  await input.setInputFiles({
    name: "PrivateSample.cbz",
    mimeType: "application/zip",
    buffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  const title = page.locator(".vt-volume").first();
  await title.waitFor();
  // Even on the same port, the alternate spelling must not expose the first cabinet.
  await page.evaluate(() => localStorage.setItem("vitrine-test-scope", "local"));
  await page.goto(preview);
  await backup.waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("vitrine-test-scope")), null);
  assert.equal(await title.count(), 0);
  await page.goto(origin);
  assert.equal(await page.evaluate(() => localStorage.getItem("vitrine-test-scope")), "local");
  await title.waitFor();
  await backup.click();
  await page.getByRole("dialog").waitFor();
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(await context.cookies(), []);
  console.log(
    "PASS loopback development server, real cabinet import and reload,",
    local.size,
    "local GET paths, no cookies or unexpected requests.",
  );
} finally {
  await browser?.close();
  await server.close();
}
