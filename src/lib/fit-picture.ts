/** Longest side still stored. Past this, extra pixels are file size, not visible detail. */
export const LONG_EDGE = 2560;
/** WebP quality. High enough that type and fine lines stay; low enough to drop the bulk. */
const QUALITY = 0.9;

export type Fitted = { blob: Blob; mime: string; width: number; height: number };

export function gifFrameCount(bytes: Uint8Array): number {
  let frames = 0;
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9) frames += 1;
  }
  return frames;
}

export function webpAnimated(bytes: Uint8Array): boolean {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 0x41 && bytes[i + 1] === 0x4e && bytes[i + 2] === 0x49 && bytes[i + 3] === 0x4d) return true;
  }
  return false;
}

async function readBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

async function animated(blob: Blob, mime: string): Promise<boolean> {
  const type = (mime || blob.type).toLowerCase();
  if (!type.includes("gif") && !type.includes("webp")) return false;
  const bytes = await readBytes(blob);
  if (type.includes("gif")) return gifFrameCount(bytes) > 1;
  return webpAnimated(bytes);
}

function encodeWebp(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/webp", QUALITY));
}

/**
 * Shrink a picture for the cabinet without keeping a second original.
 * Oversized sides scale to 2560. The result is high-quality WebP.
 * Animated files, and any result that is not actually smaller, stay as they were.
 */
export async function fitPicture(blob: Blob, mime: string): Promise<Fitted> {
  const type = mime || blob.type || "image/jpeg";
  if (await animated(blob, type)) {
    const bitmap = await createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return { blob, mime: type, ...size };
  }

  const bitmap = await createImageBitmap(blob);
  try {
    const long = Math.max(bitmap.width, bitmap.height, 1);
    const alreadyTight = (type.includes("jpeg") || type.includes("webp")) && long <= LONG_EDGE;
    if (alreadyTight) return { blob, mime: type, width: bitmap.width, height: bitmap.height };
    const scale = Math.min(1, LONG_EDGE / long);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return { blob, mime: type, width: bitmap.width, height: bitmap.height };
    context.imageSmoothingEnabled = scale < 1;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    const encoded = await encodeWebp(canvas);
    if (!encoded || encoded.size >= blob.size) {
      return { blob, mime: type, width: bitmap.width, height: bitmap.height };
    }
    return { blob: encoded, mime: "image/webp", width, height };
  } finally {
    bitmap.close();
  }
}
