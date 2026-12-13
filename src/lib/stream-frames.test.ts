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
