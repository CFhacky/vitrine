import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { hostScheduler, requestWithRetries } from "./host-scheduler.ts";

const ok = { kind: "done", status: 200 } as const;
function clock(t: TestContext) {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return {
    elapsed: () => Date.now() - start,
    async tick(ms: number) {
      t.mock.timers.tick(ms);
      await flush();
    },
  };
}

for (const size of [8, 200])
  test(`pace ${size} failed requests on one host, then recover from a single slot`, async (t) => {
    const { tick, elapsed } = clock(t);
    const schedule = hostScheduler();
    const failures = [
      "That site could not be reached.",
      "The connection dropped.",
      "That site took too long to answer.",
    ];
    const hits: number[] = [];
    const attempts = Array<number>(size).fill(0);
    const failed = attempts.map((_, index) => {
      const message = failures[index % failures.length];
      return assert.rejects(
        requestWithRetries(schedule, "offline.test", undefined, async () => {
          hits.push(elapsed());
          attempts[index]++;
          throw Error(message);
        }),
        size === 200 ? /unreachable.*Retry the incomplete import later/ : { message },
      );
    });
    await flush();
    assert.deepEqual(hits, [0, 0, 0]);
    const controller = new AbortController();
    let unwanted = 0;
    const cancelled = assert.rejects(
      requestWithRetries(schedule, "offline.test", controller.signal, async () => {
        unwanted++;
        return ok;
      }),
      { name: "AbortError" },
    );
    const healthy: number[] = [];
    const other = () =>
      requestWithRetries(schedule, "healthy.test", undefined, async () => {
        healthy.push(elapsed());
        return ok;
      });
    await other();
    await tick(399);
    controller.abort();
    await cancelled;
    assert.equal(hits.length, 3);
    const rest = size === 200 ? 25 : size * 3 - 3;
    await tick(1);
    for (let i = 1; i < rest; i++) await tick(400);
    if (size === 200) {
      assert.equal(elapsed(), 10_000);
      await tick(29_999);
      assert.equal(attempts.filter(Boolean).length, 28);
      assert.equal(Math.max(...attempts), 1);
      await assert.rejects(
        schedule("offline.test", undefined, async () => ok),
        /unreachable/,
      );
    } else {
      assert.deepEqual(attempts, Array(size).fill(3));
      await tick(399);
    }
    await Promise.all(failed);
    assert.equal(unwanted, 0);
    assert.deepEqual(
      hits.slice(3),
      Array.from({ length: rest }, (_, i) => (i + 1) * 400),
    );

    const last = hits.at(-1);
    await other();
    assert.deepEqual(healthy, [0, size === 200 ? 39_999 : 8_799]);
    await tick(1);
    let active = 0;
    let peak = 0;
    const wave = Array.from({ length: 30 }, () =>
      requestWithRetries(schedule, "offline.test", undefined, async () => {
        peak = Math.max(peak, ++active);
        await flush();
        active--;
        return ok;
      }),
    );
    await Promise.resolve();
    assert.equal(active, 1);
    await Promise.all(wave);
    assert.equal(peak, 5);
    t.diagnostic(
      JSON.stringify({ size, hits: hits.length, last, recovery: elapsed(), healthy, peak }),
    );
  });

test("an aborted transport or a validation error cannot throttle the next page", async (t) => {
  const { elapsed } = clock(t);
  const schedule = hostScheduler();
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    requestWithRetries(schedule, "a.test", controller.signal, async () => {
      calls++;
      controller.abort();
      throw Error("The connection dropped.");
    }),
    { name: "AbortError" },
  );
  await assert.rejects(
    requestWithRetries(schedule, "a.test", undefined, async () => {
      calls++;
      throw Error("That picture is larger than 12 MB.");
    }),
    /larger/,
  );
  await requestWithRetries(schedule, "a.test", undefined, async () => {
    calls++;
    return ok;
  });
  assert.equal(calls, 3);
  assert.equal(elapsed(), 0);
});

test("a quiet interval or a successful response separates unrelated connection failures", async (t) => {
  const { tick } = clock(t);
  const schedule = hostScheduler();
  const failure = () =>
    assert.rejects(
      schedule("a.test", undefined, async () => {
        throw Error("The connection dropped.");
      }),
      /dropped/,
    );
  const success = () => schedule("a.test", undefined, async () => ok);
  await failure();
  await tick(15_000);
  await failure();
  await tick(400);
  await success();
  await tick(9_600);
  await failure();
  await tick(400);
  await success();
});

test("a later connection drop cannot shorten another request's Retry-After", async (t) => {
  const { tick, elapsed } = clock(t);
  const schedule = hostScheduler();
  const reply = schedule(
    "a.test",
    undefined,
    async () => ({ kind: "done", status: 503, retryAfter: "45" }) as const,
  );
  const delayed = assert.rejects(
    schedule("a.test", undefined, async () => {
      await reply;
      throw Error("That site took too long to answer.");
    }),
    /too long/,
  );
  await Promise.all([reply, delayed]);
  let hits = 0;
  const run = () =>
    schedule("a.test", undefined, async () => {
      hits++;
      return ok;
    });
  await tick(34_999);
  await assert.rejects(run(), /asked to pause/);
  await tick(1);
  const next = requestWithRetries(schedule, "a.test", undefined, async () => {
    if (++hits === 1) throw Error("The connection dropped.");
    return ok;
  });
  await tick(9_999);
  assert.equal(hits, 0);
  await tick(1);
  assert.equal(hits, 1);
  await tick(400);
  await next;
  assert.equal(hits, 2);
  assert.equal(elapsed(), 45_400);
});

test("a healthy in-flight sibling ends an offline pause without bypassing transport pacing", async (t) => {
  const { tick } = clock(t);
  const schedule = hostScheduler();
  let drop!: () => void;
  let recover!: () => void;
  const delayed = assert.rejects(
    schedule("a.test", undefined, async () => {
      await new Promise<void>((resolve) => {
        drop = resolve;
      });
      throw Error("The connection dropped.");
    }),
    /dropped/,
  );
  const healthy = schedule("a.test", undefined, async () => {
    await new Promise<void>((resolve) => {
      recover = resolve;
    });
    return ok;
  });
  await assert.rejects(
    schedule("a.test", undefined, async () => {
      throw Error("The connection dropped.");
    }),
    /dropped/,
  );
  await tick(10_000);
  drop();
  await delayed;
  await assert.rejects(
    schedule("a.test", undefined, async () => ok),
    /unreachable/,
  );
  recover();
  await healthy;
  let hits = 0;
  const next = schedule("a.test", undefined, async () => {
    hits++;
    return ok;
  });
  await tick(399);
  assert.equal(hits, 0);
  await tick(1);
  await next;
  assert.equal(hits, 1);
});
