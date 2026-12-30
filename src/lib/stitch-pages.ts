import { checkJoin, readPanel } from "./seam-review.ts";

export type SizedPage = { width: number; height: number };

/**
 * Detect non-overlapping consecutive `(top, bottom)` pairs produced by horizontal page slicing
 * (for example, Ch 126's 1400x1500 + 1400x557 pairs that recombine into 1400x2057).
 */
export function detectSplitPairs(pages: readonly SizedPage[]): [number, number][] {
  const pairs: [number, number][] = [];
  for (let i = 0; i + 1 < pages.length; i += 1) {
    const top = pages[i];
    const bottom = pages[i + 1];
    if (!top || !bottom) continue;
    if (top.width < 400 || top.height <= 0 || bottom.width < 400 || bottom.height <= 0) continue;
    if (Math.abs(top.width - bottom.width) > 4) continue;
    const topRatio = top.height / top.width;
    const bottomRatio = bottom.height / bottom.width;
    const combinedRatio = (top.height + bottom.height) / top.width;
    if (topRatio >= 0.75 && topRatio <= 1.25 && bottomRatio <= 0.65 && combinedRatio >= 1.2 && combinedRatio <= 1.7) {
      pairs.push([i, i + 1]);
      i += 1;
    }
  }
  return pairs;
}

/** Vertically stitch two image blobs into a single WebP (or JPEG fallback) blob in the browser. */
export async function stitchPairBlob(
  topBlob: Blob,
  bottomBlob: Blob,
): Promise<{ blob: Blob; mime: string; width: number; height: number }> {
  const top = await readPanel(topBlob);
  let bottom: ImageBitmap | undefined;
  const canvas = document.createElement("canvas");
  try {
    bottom = await readPanel(bottomBlob);
    checkJoin(top,bottom);
    const width = Math.max(top.width, bottom.width);
    const height = top.height + bottom.height;
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D context is unavailable.");
    context.drawImage(top, 0, 0);
    context.drawImage(bottom, 0, top.height);
    const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.92));
    if (webp && webp.size > 0) return { blob: webp, mime: "image/webp", width, height };
    const jpg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!jpg) throw new Error("Could not encode stitched page.");
    return { blob: jpg, mime: "image/jpeg", width, height };
  } finally {
    top.close();
    bottom?.close();
    canvas.width = canvas.height = 0;
  }
}
