import type { ImageSize } from "../lib/image-probe.ts";

// Check container boundaries without decompressing pixels. Browsers can
// expand a GIF's canvas to fit an oversized frame, even when the declared
// screen and the catalog agree. Each frame must fit the approved bounds.
function boundedGif(bytes: Buffer, size: ImageSize) {
  if (bytes.length < 13 || !/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return false;
  const palette = (flags: number) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  let offset = 13 + palette(bytes[10]);
  let seenFrame = false;
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x3b) return seenFrame;
    if (marker === 0x2c) {
      if (offset + 9 > bytes.length) return false;
      const left = bytes.readUInt16LE(offset);
      const top = bytes.readUInt16LE(offset + 2);
      const width = bytes.readUInt16LE(offset + 4);
      const height = bytes.readUInt16LE(offset + 6);
      if (!width || !height || left + width > size.width || top + height > size.height)
        return false;
      offset += 9 + palette(bytes[offset + 8]) + 1; // descriptor, palette, LZW code size
      if (!bytes[offset]) return false;
      seenFrame = true;
    } else if (marker === 0x21) {
      offset++; // extension label
    } else return false;
    // Frame and extension data use length-prefixed sub-blocks.
    while (offset < bytes.length && bytes[offset]) offset += 1 + bytes[offset];
    offset++;
  }
  return false;
}

const signature = Buffer.from("89504e470d0a1a0a", "hex");

// Decoders disagree on a missing IEND. Follow chunk lengths so an IEND
// within image data cannot hide truncation. Leave any trailing bytes alone.
function completePng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(signature)) return false;
  let pixels = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (offset + 12 + length > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (offset === 8 && (type !== "IHDR" || length !== 13)) return false;
    if (type === "IDAT" && length) pixels = true;
    if (type === "IEND") return pixels && length === 0;
    offset += 12 + length;
  }
  return false;
}

// WebKit can decode an incomplete WebP. Check the RIFF boundary and
// every top-level chunk, including the pad byte after odd lengths.
function completeWebP(bytes: Buffer) {
  if (bytes.length < 30) return false;
  const end = bytes.readUInt32LE(4) + 8;
  if (end < 30 || end > bytes.length) return false;
  let offset = 12;
  while (offset + 8 <= end) {
    const length = bytes.readUInt32LE(offset + 4);
    offset += 8 + length + (length & 1);
  }
  return offset === end;
}

// A complete thumbnail inside an APP segment can carry its own end
// marker. Skip length-delimited segments, including EXIF and the tables
// between progressive scans, before accepting the main image's EOI.
function completeJpeg(bytes: Buffer) {
  let offset = 2; // sniffImageMime has already checked the SOI marker.
  let scan = -1;
  while (offset < bytes.length) {
    const marker = bytes.indexOf(0xff, offset);
    if (marker < 0) return false;
    offset = marker + 1;
    while (bytes[offset] === 0xff) offset++; // marker fill
    const code = bytes[offset++];
    if (code === 0xd9) return scan >= 0 && marker > scan;
    if (code === 0xd8) return false;
    // Stuffed bytes, temporary and restart markers have no length.
    if (code === 0 || code === 1 || (code >= 0xd0 && code <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    offset += length;
    if (code === 0xda) scan = offset;
  }
  return false;
}

export function withinOfflineBounds(bytes: Buffer, mime: string, size: ImageSize) {
  if (size.width * size.height > 48_000_000) return false;
  if (mime === "image/jpeg") return completeJpeg(bytes);
  if (mime === "image/webp") return completeWebP(bytes);
  if (mime === "image/gif") return boundedGif(bytes, size);
  if (mime === "image/png") return completePng(bytes);
  return true;
}
