import { strict as assert } from "node:assert";
import test from "node:test";
import { pageProfile } from "./page-profile.ts";

test("invisible colour does not imply colour artwork on white paper", () => {
  assert.deepEqual(pageProfile(new Uint8ClampedArray([0, 0, 255, 0, 255, 0, 0, 0])), {
    palette: "monochrome",
    tone: "near white",
    transparent: true,
    colourPercent: 0,
    tonalRange: 0,
  });
});

test("invalid sample buffers are rejected, small neutral channel differences tolerated", () => {
  assert.throws(() => pageProfile(new Uint8ClampedArray(0)));
  assert.throws(() => pageProfile(new Uint8ClampedArray(3)));
  const newsprint = pageProfile(new Uint8ClampedArray([240, 236, 228, 255, 24, 16, 3, 255]));
  assert.equal(newsprint.palette, "monochrome");
  assert.equal(newsprint.tone, "varied");
});
