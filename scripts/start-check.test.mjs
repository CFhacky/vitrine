import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// Read the shipped commands on every platform. cmd.exe and Windows browser
// handoff still need separate installation testing.
async function commands(file) {
  return (await readFile(new URL("../" + file, import.meta.url), "utf8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

test("the existing profile opens only after both launcher paths check localhost:8080", async () => {
  const lines = await commands("start-vitrine.bat");
  const probe = "node scripts\\start-check.mjs 8080";
  const first = lines.indexOf(probe);
  const wait = lines.indexOf(probe + " --wait");
  const start = lines.findIndex((line) => /^start .*"npm\.cmd run dev"$/i.test(line));
  assert.ok(first >= 0 && first < start && start < wait);
  assert.deepEqual(lines.slice(first + 1, first + 3), [
    'if "%errorlevel%"=="0" goto ready',
    'if not "%errorlevel%"=="2" goto failed',
  ]);
  assert.deepEqual(lines.slice(wait + 1, wait + 4), [
    'if not "%errorlevel%"=="0" goto failed',
    ":ready",
    'start "" "http://localhost:8080/"',
  ]);
});

test("preview launcher refuses an occupied port instead of opening another cabinet origin", async (t) => {
  const lines = await commands("preview-vitrine.bat");
  const command = lines.find((line) => /^node /i.test(line));
  assert.ok(command);
  const [, cli, ...args] = command.split(/\s+/);
  assert.equal(cli, "node_modules\\vite\\bin\\vite.js");
  assert.deepEqual(args, [
    "dev",
    "--host",
    "127.0.0.1",
    "--port",
    "18264",
    "--strictPort",
    "--open",
  ]);

  // Exercise the actual Vite CLI without touching the preview port,
  // launching a browser or loading the application and its plugins.
  const root = await mkdtemp(join(tmpdir(), "vitrine-launch-"));
  const server = createServer();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = String(server.address().port);
  args[args.indexOf("--port") + 1] = port;
  const vite = fileURLToPath(new URL("../" + cli.replaceAll("\\", "/"), import.meta.url));
  await assert.rejects(
    promisify(execFile)(process.execPath, [vite, ...args.filter((arg) => arg !== "--open")], {
      cwd: root,
      timeout: 30000,
    }),
    (error) => error.code === 1 && error.stderr.includes("Port " + port + " is already in use"),
  );
});

test("Windows launchers stop on a failed working directory change before npm or Node", async () => {
  for (const file of ["preview-vitrine.bat", "start-vitrine.bat"]) {
    const lines = await commands(file);
    assert.deepEqual(
      lines.slice(0, 3),
      ["@echo off", "setlocal", 'cd /d "%~dp0" || goto failed'],
      file,
    );
    const failure = lines.indexOf(":failed");
    assert.ok(failure > 2);
    assert.ok(lines.slice(failure).includes("exit /b 1"));
  }
});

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

test("launcher requests plain HTML and refuses downloads or unsupported encodings", async (t) => {
  let headers;
  const requested = [];
  const server = createServer((req, res) => {
    requested.push(req.headers["accept-encoding"]);
    res.writeHead(200, { "Content-Type": "text/html", ...headers });
    res.end(page);
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  headers = { "Content-Disposition": 'attachment; filename="index.html"' };
  assert.equal(await check(port), 1);
  headers = { "Content-Disposition": ['inline; filename="index.html"', "attachment"] };
  assert.equal(await check(port), 1);
  headers = { "Content-Encoding": "gzip" };
  assert.equal(await check(port), 1);
  headers = {
    "Content-Disposition": 'Inline; filename="index.html"',
    "Content-Encoding": "identity",
  };
  assert.equal(await check(port), 0);
  assert.deepEqual(requested, Array(4).fill("identity"));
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
