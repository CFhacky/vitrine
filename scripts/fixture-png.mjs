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
  const lines = Buffer.alloc(1025 * 1024);
  for (let y = 0; y < 1024; y++) {
    lines.fill((y + i) % 256, y * 1025 + 1, (y + 1) * 1025);
  }
  return encode(lines, 0);
}

// Four synthetic skyline panels with changing moon, towers and window lights.
// A 12-bit footer lets a second process verify order from actual pixels.
export function illustratedPng(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed >= 4096) throw RangeError("Invalid plate");
  const lines = Buffer.alloc(1025 * 1024);
  let state = seed + 1;
  function random(max) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  }
  for (let y = 0; y < 1024; y++) lines.fill(255, y * 1025 + 1, (y + 1) * 1025);
  for (const x of [16, 520]) {
    for (const y of [16, 488]) {
      const moon = 65 + random(356);
      for (let row = 0; row < 456; row++) {
        const first = (y + row) * 1025 + x + 1;
        lines.fill(20 + (row >> 2), first, first + 488);
        for (let star = 0; star < 5; star++) lines[first + random(488)] = 218;
        if (Math.abs(row - 100) < 48) {
          const half = Math.floor(Math.sqrt(48 ** 2 - (row - 100) ** 2));
          lines.fill(235, first + moon - half, first + moon + half);
        }
      }
      for (let tower = 0; tower < 488; tower += 61) {
        const top = 110 + random(280);
        const shade = random(40);
        for (let row = top; row < 456; row++) {
          const first = (y + row) * 1025 + x + tower + 1;
          lines.fill(shade, first, first + 60);
        }
        for (let row = top + 4; row < 456; row += 12) {
          const first = (y + row) * 1025 + x + tower + 1;
          for (let col = 4; col < 56; col += 10) {
            const light = 48 + random(208);
            for (let dy = 0; dy < 6 && row + dy < 456; dy++) {
              const left = first + col + dy * 1025;
              lines.fill(light, left, left + 5);
            }
          }
        }
      }
    }
  }
  for (let y = 960; y < 1008; y++) {
    for (let bit = 0; bit < 12; bit++) {
      const first = y * 1025 + 33 + bit * 80;
      lines.fill(seed & (1 << bit) ? 0 : 255, first, first + 80);
    }
  }
  return encode(lines, 1);
}

function encode(lines, level) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1024);
  header.writeUInt32BE(1024, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(lines, { level })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
