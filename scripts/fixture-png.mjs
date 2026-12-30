import { crc32, deflateSync } from "node:zlib";

// A distinct 1024² grayscale plate for each input 0–255.
function chunk(type, bytes) {
  const result = Buffer.alloc(12 + bytes.length);
  result.writeUInt32BE(bytes.length);
  result.write(type, 4);
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

export function fixturePng(i) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1024);
  header.writeUInt32BE(1024, 4);
  header[8] = 8;
  const lines = Buffer.alloc(1025 * 1024);
  for (let y = 0; y < 1024; y++) {
    lines.fill((y + i) % 256, y * 1025 + 1, (y + 1) * 1025);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(lines, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
