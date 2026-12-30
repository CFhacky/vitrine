import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("./start-check.mjs", import.meta.url));
async function check(port, ...args) {
  try {
    await promisify(execFile)(process.execPath, [script, String(port), ...args]);
    return 0;
  } catch (error) {
    return error.code;
  }
}

test("launcher waits for Vitrine, refuses unrelated hosts and never follows redirects", async (t) => {
  let status = 200;
  let body = "<title>Other service</title>";
  let redirected = false;
  const server = createServer((req, res) => {
    if (req.url !== "/") redirected = true;
    res.writeHead(status, { "Content-Type": "text/html", Location: "/unexpected" });
    res.end(body);
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  assert.equal(await check(port), 1);
  body = page;
  status = 302;
  assert.equal(await check(port), 1);
  assert.equal(redirected, false);
  status = 200;
  assert.equal(await check(port), 0);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await check(port), 2);
  const waiting = check(port, "--wait");
  await new Promise((resolve) => setTimeout(resolve, 250));
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  assert.equal(await waiting, 0);
});

const page =
  '<!DOCTYPE html><html><head><title>Vitrine</title><meta name="description" content="A private cabinet for manga chapters gathered from public pages."/></head><body>Opening cabinet…</body></html>';

test("launcher refuses malformed, incomplete and redirecting responses", async (t) => {
  let fixture;
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...fixture.headers });
    res.end(fixture.body ?? page);
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const failures = [];
  for (const [label, sample] of [
    ["bad mime", { headers: { "Content-Type": "text/html-unknown" } }],
    ["wrong mime", { headers: { "Content-Type": "text/plain" } }],
    ["refresh header", { headers: { Refresh: "0; url=/unexpected" } }],
    [
      "refresh tag",
      {
        body: page.replace(
          "</head>",
          '<meta http-equiv="refresh" content="0;url=/unexpected"></head>',
        ),
      },
    ],
    [
      "incomplete response",
      { headers: { "Content-Length": Buffer.byteLength(page) + 100, Connection: "close" } },
    ],
    ["missing head", { body: page.slice(0, page.indexOf("</head>")) }],
    ["oversize", { body: page + "x".repeat(300000) }],
  ]) {
    fixture = sample;
    if ((await check(port)) !== 1) failures.push(label);
  }
  assert.deepEqual(failures, []);
});

test("launcher permits a cold Vite render within its startup window", async (t) => {
  const server = createServer((req, res) =>
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(page);
    }, 5250),
  );
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.equal(await check(server.address().port, "--wait"), 0);
});
