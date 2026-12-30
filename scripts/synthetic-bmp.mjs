// Each BMP has 1,023 rows of 1,024 32-bit pixels and a 4 KiB header region.
// Distinct colors prevent the native store from deduplicating the payload.
export function makePage(index) {
  const page = Buffer.alloc(4 * 1024 * 1024);
  page.write("BM");
  page.writeUInt32LE(page.length, 2);
  page.writeUInt32LE(4096, 10);
  page.writeUInt32LE(40, 14);
  page.writeInt32LE(1024, 18);
  page.writeInt32LE(1023, 22);
  page.writeUInt16LE(1, 26);
  page.writeUInt16LE(32, 28);
  page.writeUInt32LE(page.length - 4096, 34);
  page.fill(Buffer.from([index, 127, 255 - index, 0]), 4096);
  return page;
}
