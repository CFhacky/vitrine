export type ImageSize = { width: number; height: number };

export type EdgeProbe = ImageSize & {
  light: number;
  strip: number;
  brand: number;
};

/** Sniff the actual container format from magic bytes rather than trusting URL extension or headers. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return null;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function u16le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function u24le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function i32le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)
  );
}

function jpegDimensions(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < bytes.length && bytes[i] === 0xff) i += 1;
    if (i >= bytes.length) break;
    const marker = bytes[i] ?? 0;
    i += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > bytes.length) break;
    const length = u16be(bytes, i);
    if (length < 2 || i + length > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && i + 7 <= bytes.length) {
      const height = u16be(bytes, i + 3);
      const width = u16be(bytes, i + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    i += length;
  }
  return null;
}

function pngDimensions(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return null;
  }
  const width = u32be(bytes, 16);
  const height = u32be(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function gifDimensions(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 10 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) return null;
  const width = u16le(bytes, 6);
  const height = u16le(bytes, 8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function webpDimensions(bytes: Uint8Array): ImageSize | null {
  if (
    bytes.length < 30 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  if (chunk === "VP8X") {
    const width = u24le(bytes, 24) + 1;
    const height = u24le(bytes, 27) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    const width = u16le(bytes, 26) & 0x3fff;
    const height = u16le(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const bits =
      (bytes[21] ?? 0) |
      ((bytes[22] ?? 0) << 8) |
      ((bytes[23] ?? 0) << 16) |
      (((bytes[24] ?? 0) << 24) >>> 0);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function bmpDimensions(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const width = Math.abs(i32le(bytes, 18));
  const height = Math.abs(i32le(bytes, 22));
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Parse pixel dimensions from JPEG, PNG, GIF, WebP, or BMP headers without decoding pixels. */
export function imageDimensions(bytes: Uint8Array): ImageSize | null {
  return (
    jpegDimensions(bytes) ??
    pngDimensions(bytes) ??
    webpDimensions(bytes) ??
    gifDimensions(bytes) ??
    bmpDimensions(bytes)
  );
}

/** Decode an edge-page blob once in the browser to measure dimensions and credit-insert pixel cues. */
export async function probeEdgeBlob(blob: Blob): Promise<EdgeProbe> {
  const bitmap = await createImageBitmap(blob);
  try {
    const width = bitmap.width;
    const height = bitmap.height;
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d");
    if (!context) return { width, height, light: 0, strip: 0, brand: 0 };

    const sampleWhite = () => {
      const data = context.getImageData(0, 0, 32, 32).data;
      let count = 0;
      const total = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        if ((data[i] ?? 0) > 200 && (data[i + 1] ?? 0) > 200 && (data[i + 2] ?? 0) > 200) count += 1;
      }
      return total === 0 ? 0 : count / total;
    };

    context.drawImage(bitmap, 0, 0, 32, 32);
    const light = sampleWhite();

    context.clearRect(0, 0, 32, 32);
    context.drawImage(bitmap, 0, height * 0.8, width, height * 0.2, 0, 0, 32, 32);
    const strip = sampleWhite();

    context.clearRect(0, 0, 32, 32);
    context.drawImage(bitmap, 0, height * 0.75, width, height * 0.25, 0, 0, 32, 32);
    const brandData = context.getImageData(0, 0, 32, 32).data;
    let orange = 0;
    const brandTotal = brandData.length / 4;
    for (let i = 0; i < brandData.length; i += 4) {
      const r = brandData[i] ?? 0;
      const g = brandData[i + 1] ?? 0;
      const b = brandData[i + 2] ?? 0;
      if (r > 170 && g < 140 && b < 100) orange += 1;
    }
    const brand = brandTotal === 0 ? 0 : orange / brandTotal;

    return { width, height, light, strip, brand };
  } finally {
    bitmap.close();
  }
}

export const DHASH_THRESHOLD = 6;

/** Hamming distance between two equal-length hexadecimal perceptual hashes (0 = identical). */
export function hammingDistanceHex(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return Number.POSITIVE_INFINITY;
  let distance = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number.parseInt(a[i] ?? "", 16);
    const vb = Number.parseInt(b[i] ?? "", 16);
    if (Number.isNaN(va) || Number.isNaN(vb)) return Number.POSITIVE_INFINITY;
    let xor = va ^ vb;
    while (xor > 0) {
      distance += xor & 1;
      xor >>>= 1;
    }
  }
  return distance;
}

/** Return true when `hash` is within `maxDist` bits of any hash in `existing`. */
export function matchesAnyDHash(
  hash: string,
  existing: Iterable<string>,
  maxDist = DHASH_THRESHOLD,
): boolean {
  if (!hash) return false;
  for (const candidate of existing) {
    if (hammingDistanceHex(hash, candidate) <= maxDist) return true;
  }
  return false;
}

/** Compute a 64-bit difference hash (dHash) as a 16-char hex string from a 9x8 grayscale sample. */
export async function computeDHash(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 9;
    canvas.height = 8;
    const context = canvas.getContext("2d");
    if (!context) return "";
    context.drawImage(bitmap, 0, 0, 9, 8);
    const data = context.getImageData(0, 0, 9, 8).data;
    const luma = (x: number, y: number) => {
      const idx = (y * 9 + x) * 4;
      return (data[idx] ?? 0) * 0.299 + (data[idx + 1] ?? 0) * 0.587 + (data[idx + 2] ?? 0) * 0.114;
    };
    let hex = "";
    for (let y = 0; y < 8; y += 1) {
      let byte = 0;
      for (let x = 0; x < 8; x += 1) {
        byte = (byte << 1) | (luma(x, y) > luma(x + 1, y) ? 1 : 0);
      }
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  } finally {
    bitmap.close();
  }
}
