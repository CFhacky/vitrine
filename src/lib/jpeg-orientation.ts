// Only read the primary directory, never thumbnails or offsets outside APP1.
function cameraOrientation(payload: Uint8Array) {
  if (payload.length < 16 || String.fromCharCode(...payload.subarray(0, 6)) !== "Exif\0\0") return;
  const tiff = new DataView(payload.buffer, payload.byteOffset + 6, payload.length - 6);
  const order = tiff.getUint16(0);
  const le = order === 0x4949;
  if ((!le && order !== 0x4d4d) || tiff.getUint16(2, le) !== 42) return;
  const directory = tiff.getUint32(4, le);
  if (directory < 8 || directory + 2 > tiff.byteLength) return;
  const count = tiff.getUint16(directory, le);
  let offset = directory + 2;
  for (let i = 0; i < count && offset + 12 <= tiff.byteLength; i++, offset += 12) {
    if (tiff.getUint16(offset, le) !== 274) continue;
    if (tiff.getUint16(offset + 2, le) !== 3 || tiff.getUint32(offset + 4, le) !== 1) return;
    const value = tiff.getUint16(offset + 8, le);
    if (value >= 1 && value <= 8) return value;
  }
}

// Read the primary orientation without duplicating compressed data. PDF
// export also uses these exact segment boundaries to omit private metadata.
export function jpegOrientation(
  bytes: Uint8Array,
  onMetadata?: (start: number, end: number) => void,
) {
  let orientation: number | undefined;
  let scanned = false;
  let entropy = false;
  if (bytes[0] !== 255 || bytes[1] !== 216) throw Error("Invalid JPEG signature.");
  for (let i = 2; i < bytes.length;) {
    if (entropy) {
      // JPEG scan data escapes each literal FF with 00 and can include
      // restart markers. Other markers start a segment between scans.
      i = bytes.indexOf(255, i);
      if (i < 0) throw Error("Missing JPEG end marker.");
    }
    const start = i;
    if (bytes[i] !== 255) throw Error("Invalid JPEG marker.");
    while (bytes[i] === 255) i++;
    const marker = bytes[i++];
    if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9) {
      if (i < bytes.length) onMetadata?.(i, bytes.length);
      return orientation ?? 1;
    }
    if (marker === 0xda && !onMetadata) return orientation ?? 1;
    entropy = marker === 0xda;
    scanned ||= entropy;
    const length = bytes[i] * 256 + bytes[i + 1];
    if (!(length >= 2 && i + length <= bytes.length)) throw Error("Invalid JPEG segment.");
    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
      if (!scanned && marker === 0xe1)
        orientation ??= cameraOrientation(bytes.subarray(i + 2, i + length));
      onMetadata?.(start, i + length);
    }
    i += length;
  }
  if (onMetadata) throw Error("Missing JPEG end marker.");
  return orientation ?? 1;
}
