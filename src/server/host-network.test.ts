import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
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

// Use only loopback. The fixture maps incomplete bodies to the same error
// as sendOnce, without changing production destination checks.
test(
  "mid-body disconnects retry twice, but an aborted response never retries",
  { timeout: 15000 },
  async (t) => {
    const schedule = hostScheduler();
    const hits = new Map<string, number[]>();
    const partial = new Map<string, ServerResponse>();
    const server = createServer((req, res) => {
      const path = req.url!;
      const times = hits.get(path) ?? [];
      times.push(performance.now());
      hits.set(path, times);
      if (path === "/healthy" || (path === "/recover" && times.length === 3)) {
        res.end("complete");
        return;
      }
      partial.set(path, res);
      res.writeHead(200, { "Content-Length": 8 });
      res.write("part");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const abort = new AbortController();
    const request = (path: string, host: string, signal?: AbortSignal) =>
      requestWithRetries(schedule, host, signal, async () => {
        const response = await fetch(base + path, { signal });
        if (!partial.has(path))
          return { kind: "done" as const, status: response.status, body: await response.text() };
        // Close only once the client has observed an actual partial body.
        const reader = response.body!.getReader();
        const { value } = await reader.read();
        assert.equal(new TextDecoder().decode(value), "part");
        const pending = reader.read();
        if (path === "/abort") abort.abort();
        else partial.get(path)!.destroy();
        partial.delete(path);
        try {
          await pending;
        } catch (cause) {
          if (!signal?.aborted) assert.ok(cause instanceof TypeError);
          throw Error("The connection dropped.", { cause });
        }
        assert.fail("A truncated response was accepted");
      });

    const aborted = assert.rejects(request("/abort", "a.test", abort.signal), {
      name: "AbortError",
    });
    const recovered = request("/recover", "a.test");
    const exhausted = assert.rejects(request("/exhaust", "a.test"), /connection dropped/i);
    const healthy = aborted.then(() => request("/healthy", "b.test"));
    const [first, last] = await Promise.all([healthy, recovered, exhausted]);
    assert.equal(first.body, "complete");
    assert.equal(last.body, "complete");
    assert.equal(hits.get("/abort")?.length, 1);
    assert.equal(hits.get("/healthy")?.length, 1);
    for (const path of ["/recover", "/exhaust"]) {
      const times = hits.get(path)!;
      assert.equal(times.length, 3);
      assert.ok(hits.get("/healthy")![0] < times[2]);
      const gaps = times.slice(1).map((time, i) => Math.round(time - times[i]));
      t.diagnostic(JSON.stringify({ path, gaps }));
      assert.ok(gaps[0] >= 390 && gaps[1] >= 790);
    }
    assert.equal((await request("/healthy", "a.test")).body, "complete");
  },
);
