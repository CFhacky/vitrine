import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { hostScheduler, requestWithRetries } from "./host-scheduler.ts";

// Synthetic replies only. No DNS resolution, sockets or real waiting.
test("two hours of staggered source outages preserve healthy lanes and exact recovery times", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  // The scheduler imports sleep from node:timers/promises by name.
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const schedule = hostScheduler();
  const blocked = /Retry the incomplete import later/;
  const hits = { a: [] as number[], b: [] as number[], healthy: [] as number[] };
  function run(host: keyof typeof hits, status = 200, retryAfter?: string, signal?: AbortSignal) {
    return requestWithRetries(schedule, host + ".test", signal, async () => {
      hits[host].push(Date.now() - start);
      return { kind: "done" as const, status, retryAfter };
    });
  }
  async function reach(ms: number) {
    t.mock.timers.tick(start + ms - Date.now());
    await flush();
  }

  await assert.rejects(run("a", 503, new Date(start + 3_600_000).toUTCString()), blocked);
  for (let minute = 1; minute < 120; minute++) {
    if (minute === 31) {
      await reach(1_850_000);
      const controller = new AbortController();
      const stopped = assert.rejects(run("b", 200, undefined, controller.signal), {
        name: "AbortError",
      });
      const resumed = run("b");
      await reach(1_859_999);
      controller.abort();
      await stopped;
      assert.deepEqual(hits.b, [60_000]);
      await reach(1_860_000);
      assert.equal((await resumed).status, 200);
    } else if (minute === 60) {
      await reach(3_590_000);
      // Only one request may run after a 503. Its new 429 must defer
      // the next queued request before that request reaches the transport.
      const renewed = assert.rejects(run("a", 429, "3600"), blocked);
      const queued = assert.rejects(run("a"), blocked);
      await reach(3_599_999);
      assert.deepEqual(hits.a, [0]);
      await reach(3_600_000);
      await Promise.all([renewed, queued]);
    } else {
      await reach(minute * 60_000);
    }
    if (minute === 1) await assert.rejects(run("b", 429, "1800"), blocked);
    if (minute < 31) await assert.rejects(run("b"), blocked);
    await assert.rejects(run("a"), blocked);
    const wave = await Promise.all(Array.from({ length: 5 }, () => run("healthy")));
    assert.ok(wave.every((reply) => reply.status === 200));
  }

  await reach(7_190_000);
  let attempt = 0;
  const recovery = requestWithRetries(schedule, "a.test", undefined, async () => {
    hits.a.push(Date.now() - start);
    return { kind: "done" as const, status: ++attempt === 1 ? 503 : 200, retryAfter: "2" };
  });
  await reach(7_199_999);
  assert.deepEqual(hits.a, [0, 3_600_000]);
  await reach(7_200_000);
  await reach(7_200_500);
  await reach(7_201_999);
  assert.equal(hits.a.length, 3);
  await reach(7_202_000);
  assert.equal((await recovery).status, 200);
  assert.deepEqual(hits.a, [0, 3_600_000, 7_200_000, 7_202_000]);
  assert.deepEqual(hits.b, [60_000, 1_860_000]);
  assert.equal(hits.healthy.length, 595);
  t.diagnostic(JSON.stringify({ a: hits.a, b: hits.b, healthy: hits.healthy.length }));
});

test("a connection loss slows queued pages on that host before the next retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.after(() => t.mock.timers.reset());
  const schedule = hostScheduler();
  const started: number[] = [];
  const enqueue = (i: number, host = "a.test") =>
    schedule(host, undefined, async () => {
      started.push(i);
      if (i === 1) throw Error("The connection dropped.");
      return { kind: "done" as const, status: 200 };
    });
  const failed = assert.rejects(enqueue(1), /connection dropped/);
  const pending = [enqueue(2), enqueue(3), enqueue(4), enqueue(5)];
  await failed;
  await enqueue(6, "b.test");
  await flush();
  assert.deepEqual(started, [1, 2, 3, 6]);
  t.mock.timers.tick(399);
  await flush();
  assert.equal(started.length, 4);
  t.mock.timers.tick(1);
  await Promise.all(pending);
  assert.deepEqual(started, [1, 2, 3, 6, 4, 5]);
});
