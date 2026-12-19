import assert from "node:assert/strict";
import test from "node:test";
import {
  DHASH_THRESHOLD,
  hammingDistanceHex,
  imageDimensions,
  matchesAnyDHash,
  sniffImageMime,
} from "./image-probe.ts";

test("computes Hamming distance and matches near-duplicate dHashes", () => {
  assert.equal(hammingDistanceHex("0000000000000000", "0000000000000000"), 0);
  assert.equal(hammingDistanceHex("0000000000000000", "000000000000000f"), 4);
  assert.equal(hammingDistanceHex("0000000000000000", "00000000000000ff"), 8);
  assert.equal(matchesAnyDHash("000000000000000f", ["0000000000000000"], DHASH_THRESHOLD), true);
  assert.equal(matchesAnyDHash("00000000000000ff", ["0000000000000000"], DHASH_THRESHOLD), false);
});

test("sniffs container mime from magic bytes", () => {
  assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(
    sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    "image/png",
  );
  assert.equal(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "image/gif");
  assert.equal(
    sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    "image/webp",
  );
  assert.equal(sniffImageMime(new Uint8Array([0x42, 0x4d, 0x00])), "image/bmp");
});

test("parses JPEG, PNG, GIF, BMP, and WebP dimensions", () => {
  // Minimal JPEG SOF0 (640x480)
  const jpg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x11, 0x00,
  ]);
  assert.deepEqual(imageDimensions(jpg), { width: 640, height: 480 });

  // PNG IHDR (1125x2000)
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  new DataView(png.buffer).setUint32(16, 1125, false);
  new DataView(png.buffer).setUint32(20, 2000, false);
  assert.deepEqual(imageDimensions(png), { width: 1125, height: 2000 });

  // GIF89a (800x600)
  const gif = new Uint8Array(10);
  gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  new DataView(gif.buffer).setUint16(6, 800, true);
  new DataView(gif.buffer).setUint16(8, 600, true);
  assert.deepEqual(imageDimensions(gif), { width: 800, height: 600 });

  // WebP VP8X (1400x1500)
  const webp = new Uint8Array(30);
  webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 0);
  const w = 1400 - 1;
  const h = 1500 - 1;
  webp[24] = w & 0xff;
  webp[25] = (w >> 8) & 0xff;
  webp[26] = (w >> 16) & 0xff;
  webp[27] = h & 0xff;
  webp[28] = (h >> 8) & 0xff;
  webp[29] = (h >> 16) & 0xff;
  assert.deepEqual(imageDimensions(webp), { width: 1400, height: 1500 });
});
