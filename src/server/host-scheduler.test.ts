import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { hostScheduler, interleaveHosts, retryDelay } from "./host-scheduler.ts";

const ok = { kind: "done", status: 200 } as const;
test("spread lanes across hosts without renumbering frames", () => {
  assert.deepEqual(
    interleaveHosts([
      "https://a.test/1",
      "https://A.test./2",
      "https://a.test/3",
      "https://b.test/a",
      "https://b.test/b",
      "bad",
    ]),
    [0, 3, 5, 1, 4, 2],
  );
});
test("parse Retry-After seconds and dates and bound malformed values", () => {
  const now = Date.UTC(2020, 1, 1);
  assert.equal(retryDelay(" 123 "), 123000);
  assert.equal(retryDelay(new Date(now + 15_000).toUTCString(), now), 15_000);
  assert.equal(retryDelay("123456789"), 86_400_000);
  for (const value of ["-4", "-0.5", "Wed, nope", "", undefined])
    assert.equal(retryDelay(value), 0);
});
test("three initial slots per host, FIFO dispatch, queued cancellation and failure cleanup", async () => {
  const run = hostScheduler(),
    started: number[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const job = (i: number, signal?: AbortSignal) =>
    run("a", signal, async () => {
      started.push(i);
      await hold;
      return ok;
    });
  const first = [job(1), job(2), job(3)];
  const controller = new AbortController();
  const cancelled = assert.rejects(job(4, controller.signal), { name: "AbortError" });
  const failed = assert.rejects(
    run("a", undefined, async () => {
      throw Error("broken");
    }),
    /broken/,
  );
  const last = job(5);
  await run("b", undefined, async () => {
    started.push(6);
    return ok;
  });
  assert.deepEqual(started, [1, 2, 3, 6]);
  controller.abort();
  await cancelled;
  release();
  await Promise.all([...first, failed, last]);
  assert.deepEqual(started, [1, 2, 3, 6, 5]);
});
test("warm up to five and reduce concurrency after throttling only on that host", async () => {
  const run = hostScheduler();
  let active = 0,
    peak = 0;
  const batch = (length: number) =>
    Promise.all(
      Array.from({ length }, () =>
        run("a", undefined, async () => {
          peak = Math.max(peak, ++active);
          await tick();
          active--;
          return ok;
        }),
      ),
    );
  await batch(30);
  assert.equal(peak, 5);
  await run("a", undefined, async () => ({ kind: "done" as const, status: 429 }));
  const start = Date.now();
  peak = 0;
  const wave = batch(4);
  await run("b", undefined, async () => ok);
  assert.equal(peak, 0);
  await wave;
  assert.ok(Date.now() - start >= 480);
  assert.equal(peak, 2);
});
test("long pauses defer to manual recovery without extra requests", async () => {
  const run = hostScheduler();
  await run("a", undefined, async () => ({
    kind: "done" as const,
    status: 503,
    retryAfter: "900",
  }));
  let calls = 0;
  await assert.rejects(
    run("a", undefined, async () => {
      calls++;
      return ok;
    }),
    /Retry the incomplete import later/,
  );
  assert.equal(calls, 0);
});
