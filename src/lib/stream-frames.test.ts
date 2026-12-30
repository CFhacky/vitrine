import assert from "node:assert/strict";
import test from "node:test";
import { encodeImageFrame, readImageFrames } from "./stream-frames.ts";

test("encodes and decodes image frames across arbitrary chunk splits", async () => {
  const f0 = encodeImageFrame(
    { index: 0, url: "https://ex.test/1.jpg", mime: "image/jpeg", byteLength: 4 },
    new Uint8Array([1, 2, 3, 4]),
  );
  const f1 = encodeImageFrame({
    index: 1,
    url: "https://ex.test/2.jpg",
    mime: "",
    byteLength: 0,
    error: "404",
  });
  const f2 = encodeImageFrame(
    { index: 2, url: "https://ex.test/3.png", mime: "image/png", byteLength: 3 },
    new Uint8Array([9, 8, 7]),
  );

  const combined = new Uint8Array(f0.length + f1.length + f2.length);
  combined.set(f0, 0);
  combined.set(f1, f0.length);
  combined.set(f2, f0.length + f1.length);

  // Split into tiny uneven chunks (3 bytes each) to stress-test framing boundaries.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < combined.length; i += 3) {
        controller.enqueue(combined.subarray(i, i + 3));
      }
      controller.close();
    },
  });

  const frames = [];
  for await (const frame of readImageFrames(stream)) {
    frames.push(frame);
  }

  assert.equal(frames.length, 3);
  assert.equal(frames[0]?.header.index, 0);
  assert.deepEqual([...(frames[0]?.bytes ?? [])], [1, 2, 3, 4]);
  assert.equal(frames[1]?.header.error, "404");
  assert.equal(frames[1]?.bytes.length, 0);
  assert.equal(frames[2]?.header.mime, "image/png");
  assert.deepEqual([...(frames[2]?.bytes ?? [])], [9, 8, 7]);
});

const sample = { index: 37, url: "https://fixture.test/海.png", mime: "image/png", byteLength: 3 };
const maxBytes = 12 * 1024 * 1024;

function fragmented(bytes: Uint8Array, size = bytes.length) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) controller.close();
      else {
        controller.enqueue(bytes.subarray(offset, offset + size));
        offset += size;
      }
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const frames = [];
  for await (const frame of readImageFrames(stream, signal)) frames.push(frame);
  return frames;
}

test("rejects malformed declarations before reading a body and cancels the source", async () => {
  const invalid = [-1, 1.5, null, undefined, "3", true, {}, maxBytes + 1];
  const headers = invalid.map((byteLength) =>
    encodeImageFrame({ ...sample, byteLength: byteLength as number }),
  );
  headers.push(
    new Uint8Array([0, 0, 0, 0]),
    new Uint8Array([0, 1, 0, 1]),
    new Uint8Array([0, 0, 0, 1, 0xff]),
  );
  for (const bytes of headers) {
    let pulls = 0,
      cancelled = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (++pulls === 1) controller.enqueue(bytes);
          else controller.close();
        },
        cancel() {
          cancelled++;
        },
      },
      { highWaterMark: 0 },
    );
    await assert.rejects(collect(stream), /Invalid chapter stream/);
    assert.equal(pulls, 1);
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
  }
});

test("return after one frame cancels upstream without requesting another chunk", async () => {
  let pulls = 0,
    cancelled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulls++;
        c.enqueue(encodeImageFrame(sample, new Uint8Array([1, 2, 3])));
      },
      cancel() {
        cancelled++;
        throw Error("already disconnected");
      },
    },
    { highWaterMark: 0 },
  );
  for await (const frame of readImageFrames(stream)) {
    assert.equal(frame.header.index, 37);
    break;
  }
  assert.equal(cancelled, 1);
  assert.equal(pulls, 1);
  assert.equal(stream.locked, false);
});

test("abort wakes a pending body read and releases the reader", async () => {
  const stop = new AbortController();
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(encodeImageFrame(sample, new Uint8Array([1])));
      },
      pull(c) {
        stop.abort();
        if (!cancelled) c.close();
      },
      cancel() {
        cancelled++;
      },
    },
    { highWaterMark: 0 },
  );
  await assert.rejects(collect(stream, stop.signal), { name: "AbortError" });
  assert.equal(cancelled, 1);
  assert.equal(stream.locked, false);
});

test("one-byte chunks preserve UTF-8, source positions and error frames in arrival order", async () => {
  const body = new Uint8Array(8193).fill(42);
  body[8192] = 9;
  const first = encodeImageFrame({ ...sample, byteLength: body.length }, body);
  const second = encodeImageFrame({
    ...sample,
    index: 2,
    mime: "",
    byteLength: 0,
    error: "missing",
  });
  const combined = new Uint8Array(first.length + second.length + 4);
  combined.set(first, 2);
  combined.set(second, 2 + first.length);
  const stream = fragmented(combined.subarray(2, -2), 1);
  const [page, failed] = await collect(stream);
  assert.deepEqual(page.header, { ...sample, byteLength: body.length });
  assert.deepEqual(page.bytes, body);
  assert.equal(failed.header.index, 2);
  assert.equal(failed.header.error, "missing");
  assert.equal(failed.bytes.length, 0);
  assert.equal(stream.locked, false);
});

test("accepts the server's exact 12 MiB cap in fragmented reads", async () => {
  const chunk = new Uint8Array(64 * 1024).fill(131);
  let remaining = maxBytes;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(0));
      c.enqueue(encodeImageFrame({ ...sample, byteLength: maxBytes }));
    },
    pull(c) {
      if (!remaining) c.close();
      else {
        remaining -= chunk.length;
        c.enqueue(chunk);
      }
    },
  });
  const [frame] = await collect(stream);
  assert.equal(frame.bytes.byteLength, maxBytes);
  assert.equal(frame.bytes[0], 131);
  assert.equal(frame.bytes.at(-1), 131);
});

test("only clean frame boundaries allow EOF", async () => {
  const full = encodeImageFrame(sample, new Uint8Array([1, 2, 3]));
  assert.deepEqual(await collect(fragmented(new Uint8Array(0))), []);
  for (const end of [1, 3, 4, full.length - 4, full.length - 1]) {
    const stream = fragmented(full.subarray(0, end));
    await assert.rejects(collect(stream), /ended mid-frame/);
    assert.equal(stream.locked, false);
  }
});

test("aborting between frames releases a paused reader and discards buffered pages", async () => {
  const stop = new AbortController();
  const page = encodeImageFrame(sample, new Uint8Array([1, 2, 3]));
  const both = new Uint8Array(page.length * 2);
  both.set(page);
  both.set(page, page.length);
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(both);
    },
    cancel() {
      cancelled++;
    },
  });
  const frames = readImageFrames(stream, stop.signal);
  assert.equal((await frames.next()).done, false);
  stop.abort();
  assert.equal(stream.locked, false);
  await assert.rejects(frames.next(), { name: "AbortError" });
  assert.equal(cancelled, 1);
});

test("producer abort propagates intact and never emits a partial page", async () => {
  const reason = new DOMException("Request cancelled", "AbortError");
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(encodeImageFrame(sample));
      },
      pull(c) {
        c.error(reason);
      },
    },
    { highWaterMark: 0 },
  );
  await assert.rejects(collect(stream), (error) => error === reason);
  assert.equal(stream.locked, false);
});
