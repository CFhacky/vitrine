import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { readImageFrames } from "../lib/stream-frames.ts";
import { chapterResponse } from "./chapter-response.ts";

const urls = Array.from({ length: 200 }, (_, i) => "https://fixture.test/" + i);
const image = { body: new Uint8Array(4096), mime: "image/png" };

test("a stalled reader holds at most one frame per lane", async () => {
  const control = new AbortController();
  let count = 0;
  const stream = chapterResponse(urls, 3, control.signal, async () => {
    count++;
    return image;
  });
  await tick();
  assert.equal(count, 3);
  const reader = stream.getReader();
  for (let n = 1; n <= 10; n++) {
    assert.equal((await reader.read()).done, false);
    await tick();
    assert.equal(count, n + 3);
  }
  await reader.cancel();
  await tick();
  assert.equal(count, 13);
});

test("the response retains source positions and a failure doesn't stall the tail", async () => {
  const control = new AbortController();
  const observed: number[] = [];
  const stream = chapterResponse(urls, 14, control.signal, async (url) => {
    const index = Number(url.split("/").pop());
    if (index % 3 === 0) await tick();
    if (index === 6) throw Error("Unavailable.");
    return { body: Uint8Array.of(index), mime: "image/png" };
  });
  for await (const { header, bytes } of readImageFrames(stream)) {
    assert.equal(header.url, urls[header.index]);
    if (header.index === 6) {
      assert.equal(header.error, "Unavailable.");
      assert.equal(bytes.length, 0);
    } else assert.deepEqual(bytes, Uint8Array.of(header.index));
    observed.push(header.index);
  }
  assert.notEqual(observed[0], 0);
  assert.deepEqual(
    observed.sort((a, b) => a - b),
    urls.map((_, index) => index),
  );
});

test("abort rejects pending reads, cancels active downloads and cannot start another", async () => {
  const control = new AbortController();
  let started = 0;
  let cancelled = 0;
  const stream = chapterResponse(urls, 2, control.signal, async (_, signal) => {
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
    return image;
  });
  const waiting = stream.getReader().read();
  await tick();
  control.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  await tick();
  assert.equal(started, 2);
  assert.equal(cancelled, 2);
  const aborted = chapterResponse(urls, 1, control.signal, async () => {
    started++;
    return image;
  });
  await assert.rejects(aborted.getReader().read(), { name: "AbortError" });
  assert.equal(started, 2);
});
