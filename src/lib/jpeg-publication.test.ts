import assert from "node:assert/strict";
import test from "node:test";
import { publicationJpeg } from "./jpeg-publication.ts";

function segment(marker: number, ...data: number[]) {
  return [255, marker, 0, data.length + 2, ...data];
}

const scan = [255, 218, 0, 2, 255, 0, 225, 255, 217];
const icc = segment(226, 4, 5, 6);
const plain = new Uint8Array([255, 216, ...icc, ...scan]);
const exif = [69, 120, 105, 102, 0, 0];

test("JPEG publication removes header metadata only and leaves the original untouched", () => {
  const le = [73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0];
  const original = new Uint8Array([
    42, 255, 216, ...segment(225, 1), ...icc, ...segment(225, ...exif, ...le),
    ...segment(237, 15), ...segment(254, 30), ...scan, 43,
  ]);
  const saved = original.slice();
  const result = publicationJpeg(original.subarray(1, -1));
  assert.deepEqual(result.data, plain);
  assert.equal(result.orientation, 6);
  assert.deepEqual(original, saved);
  assert.equal(publicationJpeg(plain).data, plain);
});

test("bad TIFF pointers, wrong field types and invalid orientations cannot consume adjacent segments", () => {
  const be = [77, 77, 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, 8, 0, 0];
  for (const [field, value] of [[7, 250], [13, 4], [17, 2], [19, 9], [19, 0], [0, 0]]) {
    const broken = be.slice();
    broken[field] = value;
    const bytes = new Uint8Array([255, 216, ...segment(225, ...exif, ...broken), ...icc, ...scan]);
    assert.deepEqual(publicationJpeg(bytes), { data: plain, orientation: 1 });
  }
  assert.throws(() => publicationJpeg(new Uint8Array([255, 216, 255, 225, 0, 20])), /segment/);
});

test("preserve stuffed bytes and restart markers while removing notes between scans and trailers", () => {
  const first = [255, 218, 0, 2, 43, 255, 0, 254, 66, 255, 212, 12];
  const second = [255, 218, 0, 2, 99, 255, 0, 217, 255, 217];
  const jpeg = Uint8Array.from([
    255, 216, ...icc, ...first, ...segment(254, 4, 1), ...segment(225, 7),
    ...segment(237, 77), ...second, 1, 2, 3,
  ]);
  const expected = Uint8Array.from([255, 216, ...icc, ...first, ...second]);
  assert.deepEqual(publicationJpeg(jpeg).data, expected);
  assert.equal(publicationJpeg(expected).data, expected);
  assert.throws(() => publicationJpeg(expected.subarray(0, -2)), /end marker/);
});
