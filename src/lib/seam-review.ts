import { imageDimensions } from "./image-probe.ts";

type Size = { width: number; height: number };

function checkSize({ width, height }: Size) {
  if (width * height > 48_000_000 || Math.max(width, height) > 16384)
    throw Error("Too large to join safely in this browser.");
}

export function checkJoin(top: Size, bottom: Size) {
  if (Math.abs(top.width - bottom.width) > 4) throw Error("Page widths no longer align.");
  checkSize({ width: Math.max(top.width, bottom.width), height: top.height + bottom.height });
}

export async function readPanel(blob: Blob) {
  const header = imageDimensions(new Uint8Array(await blob.slice(0, 65536).arrayBuffer()));
  if (header) checkSize(header);
  const panel = await createImageBitmap(blob);
  try {
    checkSize(panel);
    return panel;
  } catch (error) {
    panel.close();
    throw error;
  }
}

// Compare the last row above and first row below the proposed cut. Flat
// margins carry little alignment evidence, even if the colours match.
export function inspectSeam(upper: Uint8ClampedArray, lower: Uint8ClampedArray) {
  if (!upper.length || upper.length !== lower.length || upper.length % 4)
    throw Error("Expected two equal-width pixel rows.");
  let error = 0;
  let strong = 0;
  let variation = 0;
  const pixels = upper.length / 4;
  const reference = [upper[0], upper[1], upper[2]];
  for (let i = 0; i < upper.length; i += 4) {
    let jump = 0;
    let texture = 0;
    for (let c = 0; c < 3; c++) {
      jump = Math.max(jump, Math.abs(upper[i + c] - lower[i + c]));
      texture = Math.max(texture, Math.abs(upper[i + c] - reference[c]));
    }
    error += jump;
    if (jump > 55) strong++;
    if (texture > 24) variation++;
  }
  const mean = error / pixels;
  const mismatch = strong / pixels;
  const signal =
    mean > 24 || mismatch > 0.1
      ? "Colour break"
      : variation / pixels < 0.03 || mean > 10
        ? "Inconclusive"
        : "Similar edges";
  return { signal, mean: Math.round(mean), abrupt: Math.round(mismatch * 100) };
}

// Use full resolution for the measurement and cap only the preview canvas.
export async function previewSeam(top: Blob, bottom: Blob, target: HTMLCanvasElement) {
  const band = 100;
  const first = await readPanel(top);
  try {
    const second = await readPanel(bottom);
    try {
      checkJoin(first, second);
      const width = Math.max(first.width, second.width);
      const overlap = Math.min(first.width, second.width);
      target.width = width;
      target.height = band * 2;
      const ctx = target.getContext("2d");
      if (!ctx) throw Error("Could not prepare seam preview.");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, width, target.height);
      ctx.drawImage(first, 0, band - first.height);
      ctx.drawImage(second, 0, band);
      const upper = ctx.getImageData(0, band - 1, overlap, 1).data;
      const lower = ctx.getImageData(0, band, overlap, 1).data;
      return { ...inspectSeam(upper, lower), widthGap: width - overlap };
    } finally {
      second.close();
    }
  } finally {
    first.close();
  }
}
