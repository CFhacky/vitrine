export type PageProfile = {
  palette: "colour" | "limited colour" | "monochrome";
  tone: "near white" | "near black" | "low contrast" | "varied";
  transparent: boolean;
  colourPercent: number;
  tonalRange: number;
};

// A small, advisory sample of the original image. Composite on white paper,
// ignoring colour hidden in transparent pixels. Never infer a page's role or
// quarantine it because of its palette, aspect ratio or blank margins.
export function pageProfile(data: Uint8ClampedArray): PageProfile {
  if (!data.length || data.length % 4) throw Error("Expected an RGBA sample.");
  const pixels = data.length / 4;
  let low = 255;
  let high = 0;
  let coloured = 0;
  let transparent = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255;
    const r = 255 + (data[i] - 255) * a;
    const g = 255 + (data[i + 1] - 255) * a;
    const b = 255 + (data[i + 2] - 255) * a;
    const tone = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    low = Math.min(low, tone);
    high = Math.max(high, tone);
    if (Math.max(r, g, b) - Math.min(r, g, b) > 24) coloured++;
    if (a < 0.95) transparent++;
  }
  const ratio = coloured / pixels;
  const tonalRange = Math.round(high - low);
  return {
    palette: ratio >= 0.1 ? "colour" : ratio >= 0.001 ? "limited colour" : "monochrome",
    tone:
      low >= 245
        ? "near white"
        : high <= 10
          ? "near black"
          : tonalRange < 18
            ? "low contrast"
            : "varied",
    transparent: transparent / pixels > 0.01,
    colourPercent: Math.round(1000 * ratio) / 10,
    tonalRange,
  };
}

export function sampleOriginal(image: ImageBitmap) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, 128, 128);
  return pageProfile(ctx.getImageData(0, 0, 128, 128).data);
}
