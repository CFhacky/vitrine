import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { fetchPublic } from "./guard.server.ts";

// Exercise the actual redirect, response and backoff code in an isolated
// test process. Both transport destinations are local generated servers.
test("redirects and retries minimize the source address on every hop", async (t) => {
  const hits: Array<{ host: string; path: string; referer?: string; time: number }> = [];
  const ports = new Map<string, number>();
  for (const host of ["reader.test", "images.test"]) {
    const server = http.createServer((req, res) => {
      hits.push({ host, path: req.url!, referer: req.headers.referer, time: performance.now() });
      if (req.url === "/start") {
        res.writeHead(302, { Location: "http://images.test/tile?size=large" });
      } else if (
        req.url === "/tile?size=large" &&
        hits.filter((h) => h.host === host).length === 1
      ) {
        res.writeHead(429, { "Retry-After": "1" });
      } else {
        res.writeHead(200, { "Content-Type": "image/png" });
      }
      res.end("fixture");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    ports.set(host, address.port);
    t.after(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
  }
  const request = http.request;
  const transport = t.mock.method(
    http,
    "request",
    (opts: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
      const port = ports.get(String(opts.hostname));
      assert.ok(port);
      return request(
        { hostname: "127.0.0.1", port, path: opts.path, headers: opts.headers, agent: false },
        callback,
      );
    },
  );
  const resolver = t.mock.method(dns, "lookup", async (name: string) => {
    assert.ok(ports.has(name));
    return [{ address: "93.184.216.34", family: 4 }];
  });
  syncBuiltinESMExports();
  t.after(() => {
    transport.mock.restore();
    resolver.mock.restore();
    syncBuiltinESMExports();
  });
  const options = {
    accept: "image/*",
    prefer: "image" as const,
    maxBytes: 1024,
    referer: "http://reader.test/book/name?test-secret=42#page-2",
  };
  const result = await fetchPublic("http://reader.test/start", options);
  assert.equal(result.body?.toString(), "fixture");
  assert.deepEqual(
    hits.map((h) => [h.host, h.path]),
    [
      ["reader.test", "/start"],
      ["images.test", "/tile?size=large"],
      ["images.test", "/tile?size=large"],
    ],
  );
  assert.ok(hits[2].time - hits[1].time >= 990);
  assert.deepEqual(
    hits.map((h) => h.referer),
    ["http://reader.test/book/name", "http://reader.test/", "http://reader.test/"],
  );
  await fetchPublic("http://images.test/plain", {
    ...options,
    referer: "https://reader.test/hidden?test-secret=42",
  });
  assert.equal(hits[3].referer, undefined);
});
