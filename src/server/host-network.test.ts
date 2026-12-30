import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { hostScheduler, requestWithRetries } from "./host-scheduler.ts";

// Only the fixture transport contacts loopback. Production DNS, address and
// redirect checks remain in fetchPublic and sendOnce.
test("two HTTP origins: respect throttling, abort, outages and recovery", async (t) => {
  const schedule = hostScheduler();
  async function origin(host: string) {
    const hits: number[] = [];
    const server = createServer((req, res) => {
      hits.push(Date.now());
      const status = Number(req.url?.slice(1));
      res.writeHead(status, { "Retry-After": status === 503 ? "11" : "1" });
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    function send(status: number, signal?: AbortSignal) {
      return async () => {
        const response = await fetch("http://127.0.0.1:" + port + "/" + status, { signal });
        await response.arrayBuffer();
        return {
          kind: "done" as const,
          status: response.status,
          retryAfter: response.headers.get("retry-after") ?? undefined,
        };
      };
    }
    return {
      hits,
      send,
      run: (codes: number[], signal?: AbortSignal) =>
        requestWithRetries(schedule, host, signal, () => send(codes.shift() ?? 200, signal)()),
    };
  }
  const a = await origin("a.test"),
    b = await origin("b.test");
  await schedule("a.test", undefined, a.send(429));
  const retry = a.run([200]);
  const controller = new AbortController();
  const cancelled = assert.rejects(a.run([200], controller.signal), { name: "AbortError" });
  controller.abort();
  await cancelled;
  assert.equal((await b.run([200])).status, 200);
  assert.equal((await retry).status, 200);
  assert.equal(a.hits.length, 2);
  assert.ok(a.hits[1] - a.hits[0] >= 1000);
  assert.ok(b.hits[0] < a.hits[1]);
  await assert.rejects(a.run([500, 503]), /Retry the incomplete import later/);
  await assert.rejects(a.run([200]), /Retry the incomplete import later/);
  assert.equal(a.hits.length, 4);
  assert.ok(a.hits[3] - a.hits[2] >= 1000);
  assert.equal((await b.run([500, 500, 500])).status, 500);
  assert.equal(b.hits.length, 4);
  t.diagnostic(JSON.stringify({ a: a.hits, b: b.hits }));
});
