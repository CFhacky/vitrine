import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { readImageFrames } from "../lib/stream-frames.ts";
import { chapterResponse } from "./chapter-response.ts";
import { hostScheduler, requestWithRetries } from "./host-scheduler.ts";

const indices = Array.from({ length: 200 }, (_, i) => i);
const healthy = indices.filter((i) => i % 3 === 1);
const missing = indices.filter((i) => i % 3 !== 1);
const urls = indices.map((i) => `https://${i % 3 === 1 ? "healthy" : "offline"}.test/${i}`);

function fixture(t: TestContext) {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const schedule = hostScheduler();
  let attempts = 0;
  let pending = 0;
  const stream = chapterResponse(urls, 6, new AbortController().signal, async (url, signal) => {
    const { hostname, pathname } = new URL(url);
    pending++;
    try {
      await requestWithRetries(schedule, hostname, signal, async () => {
        if (hostname === "offline.test") {
          attempts++;
          throw Error("The connection dropped.");
        }
        return { kind: "done", status: 200 } as const;
      });
      return { body: Uint8Array.of(Number(pathname.slice(1))), mime: "image/png" };
    } finally {
      pending--;
    }
  });
  const control = new AbortController();
  const pages: number[] = [];
  const gaps: number[] = [];
  let deferred = 0;
  const draining = (async () => {
    for await (const { header, bytes } of readImageFrames(stream, control.signal)) {
      assert.equal(header.url, urls[header.index]);
      if (header.error) {
        assert.equal(bytes.length, 0);
        assert.equal(header.mime, "");
        if (header.error !== "The connection dropped.") {
          assert.match(header.error, /Retry the incomplete import later/);
          deferred++;
        }
        gaps.push(header.index);
      } else {
        assert.deepEqual(bytes, Uint8Array.of(header.index));
        pages.push(header.index);
      }
    }
  })();
  return {
    stream,
    schedule,
    control,
    pages,
    gaps,
    draining,
    counts: () => ({ attempts, pending, deferred }),
    async tick(ms: number) {
      t.mock.timers.tick(ms);
      await flush();
    },
  };
}

test("a sustained outage yields one gap per failed chapter ordinal while healthy pages arrive immediately", async (t) => {
  const run = fixture(t);
  await flush();
  assert.deepEqual(run.pages, healthy);
  assert.deepEqual(run.gaps, []);
  // Allow any individual retry already sleeping at the cutoff to rejoin the host queue.
  for (let i = 0; i < 27; i++) await run.tick(400);
  const { attempts, pending, deferred } = run.counts();
  t.diagnostic(
    JSON.stringify({
      attempts,
      pending,
      deferred,
      healthy: run.pages.length,
      gaps: run.gaps.length,
    }),
  );
  assert.equal(pending, 0);
  await run.draining;
  assert.equal(attempts, 3 + 10_000 / 400);
  assert.ok(deferred > 0);
  assert.deepEqual(
    run.gaps.sort((a, b) => a - b),
    missing,
  );
  assert.deepEqual(run.pages, healthy);
  assert.equal(run.stream.locked, false);

  // Retry only the gaps once the 30-second offline pause expires. A retry
  // frame's index addresses the retry manifest, not the full chapter.
  await run.tick(40_000 - 10_800);
  const retry = chapterResponse(
    run.gaps.map((index) => urls[index]),
    6,
    new AbortController().signal,
    async (url, signal) => {
      const { hostname, pathname } = new URL(url);
      await requestWithRetries(
        run.schedule,
        hostname,
        signal,
        async () => ({ kind: "done", status: 200 }) as const,
      );
      return { body: Uint8Array.of(Number(pathname.slice(1))), mime: "image/png" };
    },
  );
  const restored: number[] = [];
  for await (const { header, bytes } of readImageFrames(retry)) {
    const original: number = run.gaps[header.index];
    assert.equal(header.url, urls[original]);
    assert.equal(header.error, undefined);
    assert.deepEqual(bytes, Uint8Array.of(original));
    restored.push(original);
  }
  assert.deepEqual(
    [...run.pages, ...restored].sort((a, b) => a - b),
    indices,
  );
});

test("stopping the frame reader during an outage cancels sleeping and queued chapter retries", async (t) => {
  const run = fixture(t);
  await flush();
  for (let i = 0; i < 24; i++) await run.tick(400);
  const { attempts, pending } = run.counts();
  assert.equal(pending, 6);
  const gaps = run.gaps.slice();
  const stopped = assert.rejects(run.draining, { name: "AbortError" });
  run.control.abort();
  await stopped;
  await flush();
  assert.equal(run.counts().pending, 0);
  assert.equal(run.stream.locked, false);
  await run.tick(60_000);
  assert.equal(run.counts().attempts, attempts);
  assert.deepEqual(run.gaps, gaps);
  assert.deepEqual(run.pages, healthy);
});
