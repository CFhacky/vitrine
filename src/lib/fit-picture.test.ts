import assert from "node:assert/strict";
import test from "node:test";
import { gifFrameCount, webpAnimated } from "./fit-picture.ts";

test("a still gif is one frame and an animated gif is more", () => {
  const still = new Uint8Array([0x47, 0x49, 0x46, 0x21, 0xf9, 0x04]);
  const moving = new Uint8Array([0x21, 0xf9, 0x00, 0x21, 0xf9]);
  assert.equal(gifFrameCount(still), 1);
  assert.equal(gifFrameCount(moving), 2);
});

test("webp animation is the ANIM chunk", () => {
  const still = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50]);
  const moving = new Uint8Array([0x41, 0x4e, 0x49, 0x4d]);
  assert.equal(webpAnimated(still), false);
  assert.equal(webpAnimated(moving), true);
});
