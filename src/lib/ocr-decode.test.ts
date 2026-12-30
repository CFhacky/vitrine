import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { createBitmapDecoder } from "./ocr-decode.ts";

const page = new Blob(["synthetic"]);

function fixture(timeoutMs?: number) {
  const events: string[] = [];
  let release!: () => void;
  let fail!: () => void;
  let id = 0;
  const decode = createBitmapDecoder(() => {
    const n = ++id;
    events.push("start " + n);
    return new Promise<ImageBitmap>((resolve, reject) => {
      release = () => resolve({ width: 1, height: 1, close: () => events.push("close " + n) });
      fail = () => reject(new DOMException("unreadable", "InvalidStateError"));
    });
  }, timeoutMs);
  return { decode, events, release: () => release(), fail: () => fail() };
}

test("OCR cancellation releases the caller before the decoder and closes late bitmaps", async () => {
  const { decode, release, events } = fixture();
  const stop = new AbortController();
  const first = decode(page, stop.signal);
  stop.abort();
  await assert.rejects(first, { name: "AbortError" });
  const retry = new AbortController();
  const next = decode(page, retry.signal);
  await assert.rejects(decode(page, new AbortController().signal), /already waiting/);
  assert.deepEqual(events, ["start 1"]);
  release();
  await Promise.resolve();
  assert.deepEqual(events, ["start 1", "close 1", "start 2"]);
  release();
  const current = await next;
  retry.abort();
  assert.deepEqual(events, ["start 1", "close 1", "start 2"]);
  current.close();
  assert.equal(events.at(-1), "close 2");
  for (const { signal } of [stop, retry])
    assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("timed out retries leave no listeners or queued work behind a stalled OCR decode", async () => {
  const { decode, release, fail, events } = fixture();
  const first = decode(page, new AbortController().signal);
  for (let i = 0; i < 64; i++) {
    const timer = new AbortController();
    const next = decode(page, timer.signal);
    timer.abort(new DOMException("expired", "TimeoutError"));
    await assert.rejects(next, { name: "TimeoutError" });
    assert.equal(getEventListeners(timer.signal, "abort").length, 0);
  }
  const retry = decode(page, new AbortController().signal);
  fail();
  await assert.rejects(first, { name: "InvalidStateError" });
  assert.deepEqual(events, ["start 1", "start 2"]);
  release();
  (await retry).close();
  assert.deepEqual(events, ["start 1", "start 2", "close 2"]);
});

test("a late decode failure cannot replace cancellation or strand a waiter", async () => {
  const { decode, release, fail, events } = fixture();
  const stop = new AbortController();
  const first = decode(page, stop.signal);
  stop.abort();
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(decode(page, stop.signal), { name: "AbortError" });
  const retry = decode(page, new AbortController().signal);
  fail();
  await Promise.resolve();
  assert.deepEqual(events, ["start 1", "start 2"]);
  release();
  (await retry).close();
  assert.equal(events.at(-1), "close 2");
});

test("visual timeouts release both callers but reserve the physical decode until it settles", async () => {
  const { decode, release, events } = fixture(1);
  const { signal } = new AbortController();
  await Promise.all([
    assert.rejects(decode(page, signal), { name: "TimeoutError" }),
    assert.rejects(decode(page, signal), { name: "TimeoutError" }),
  ]);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.deepEqual(events, ["start 1"]);
  const retry = decode(page, signal);
  release();
  await Promise.resolve();
  assert.deepEqual(events, ["start 1", "close 1", "start 2"]);
  release();
  (await retry).close();
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(events.at(-1), "close 2");
});
