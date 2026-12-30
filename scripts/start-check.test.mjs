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
  '<!DOCTYPE html><html><head><title>Vitrine</title><meta name="description" content="A private cabinet for manga chapters gathered from public pages."/></head><body><!--$--><p role="status">Opening cabinet…</p><!--/$--></body></html>';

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
    ["head only", { body: page.slice(0, page.indexOf("<body>")) }],
    [
      "head hidden in a comment",
      { body: "<!--" + page + "--><html><body>Other app</body></html>" },
    ],
    ["wrong application body", { body: page.replace("Opening cabinet…", "Wrong application") }],
    ["unrelated metadata", { body: page.replace('name="description"', 'name="other"') }],
    [
      "foreign base",
      { body: page.replace("</head>", '<base href="https://example.invalid/"></head>') },
    ],
    [
      "foreign entry point",
      { body: page.replace("</body>", '<script src="//example.invalid/app.js"></script></body>') },
    ],
    [
      "unquoted foreign preload",
      {
        body: page.replace(
          "</head>",
          "<link rel=modulepreload href=https://example.invalid/app.js></head>",
        ),
      },
    ],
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

test("launcher accepts the local dev and packaged cabinet shells", async (t) => {
  let shell;
  const server = createServer((req, res) => {
    assert.equal(req.headers.host, "localhost:" + server.address().port);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(shell);
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  for (const entry of ["/@id/virtual:tanstack-start-dev-client-entry", "/assets/index-ab12.js"]) {
    shell = page
      .replace("<html>", '<html lang="en" class="antialiased">')
      .replace("</head>", '<link rel="modulepreload" href="' + entry + '"/></head>')
      .replace("</body>", '<script type="module" src="' + entry + '"></script></body>');
    assert.equal(await check(server.address().port), 0);
  }
});

test("a second localhost listener that appears during cold startup blocks handoff", async (t) => {
  const v6 = createServer((req, res) => res.end("Unrelated service"));
  const v4 = createServer((req, res) => {
    // Delay IPv4 readiness until after the initial IPv6 probe has had
    // a chance to finish. No request ever leaves this disposable origin.
    setTimeout(
      () =>
        v6.listen({ host: "::1", port: v4.address().port, ipv6Only: true }, () => {
          res.setHeader("Content-Type", "text/html");
          res.end(page);
        }),
      150,
    );
  });
  t.after(() => {
    v4.close();
    v6.close();
  });
  try {
    await new Promise((resolve, reject) => {
      v6.once("error", reject);
      v6.listen(0, "::1", resolve);
    });
  } catch (error) {
    if (["EAFNOSUPPORT", "EADDRNOTAVAIL", "ENETUNREACH"].includes(error.code))
      return t.skip("IPv6 loopback unavailable");
    throw error;
  }
  await new Promise((resolve) => v6.close(resolve));
  await new Promise((resolve) => v4.listen(0, "127.0.0.1", resolve));
  assert.equal(await check(v4.address().port, "--wait"), 1);
});
