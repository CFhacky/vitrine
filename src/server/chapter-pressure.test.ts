import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { readImageFrames } from "../lib/stream-frames.ts";
import { chapterResponse } from "./chapter-response.ts";
import { hostScheduler } from "./host-scheduler.ts";

for (const lanes of [2, 14]) {
  test(`a stalled source cannot occupy all ${lanes} lanes while healthy pages remain`, async () => {
    const urls = Array.from(
      { length: 200 },
      (_, i) => `https://${i < 100 ? "stalled" : "healthy"}.test/${i}`,
    );
    const signal = new AbortController().signal;
    const schedule = hostScheduler();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = 0;
    const stream = chapterResponse(urls, lanes, signal, async (url, requestSignal) => {
      const { hostname, pathname } = new URL(url);
      // Use the same per-host admission gate as a real download. Waiting
      // for a host slot must not crowd every healthy page out of the stream.
      await schedule(hostname, requestSignal, async () => {
        if (hostname === "stalled.test") {
          stalled++;
          await hold;
        }
        return { kind: "done", status: 200 } as const;
      });
      return { body: Uint8Array.of(Number(pathname.slice(1))), mime: "image/png" };
    });
    const seen: number[] = [];
    const draining = (async () => {
      for await (const { header, bytes } of readImageFrames(stream)) {
        assert.equal(header.url, urls[header.index]);
        assert.deepEqual(bytes, Uint8Array.of(header.index));
        seen.push(header.index);
      }
    })();
    try {
      // Only the stalled source awaits a non-microtask boundary.
      await flush();
      assert.ok(stalled > 0 && stalled <= 3);
      assert.equal(seen.length, 100);
      assert.ok(seen.every((index) => index >= 100));
    } finally {
      release();
      await draining;
    }
    assert.deepEqual(
      seen.sort((a, b) => a - b),
      urls.map((_, index) => index),
    );
  });
}

test("cancelling an unread response releases active and queued host requests", async () => {
  const schedule = hostScheduler();
  const urls = Array.from({ length: 20 }, (_, i) => "https://stalled.test/" + i);
  const control = new AbortController();
  let started = 0,
    cancelled = 0,
    finished = 0;
  const stream = chapterResponse(urls, 8, control.signal, async (_, signal) => {
    try {
      await schedule("stalled.test", signal, async () => {
        started++;
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              cancelled++;
              resolve();
            },
            { once: true },
          ),
        );
        return { kind: "done", status: 200 } as const;
      });
      return { body: Uint8Array.of(1), mime: "image/png" };
    } finally {
      finished++;
    }
  });
  await flush();
  assert.equal(started, 3);
  await stream.cancel();
  await flush();
  assert.deepEqual({ started, cancelled, finished }, { started: 3, cancelled: 3, finished: 8 });
  assert.equal(control.signal.aborted, false);
  const retry = await schedule(
    "stalled.test",
    undefined,
    async () => ({ kind: "done", status: 200 }) as const,
  );
  assert.equal(retry.status, 200);
});
