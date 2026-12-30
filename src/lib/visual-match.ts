// Evaluate only the selected comparison chapter. Never persist previews or
// fingerprints, and keep just one decoded candidate alive at a time.
type Sample = { values: Float32Array; norm: number };
export async function visualSample(blob: Blob, signal: AbortSignal): Promise<Sample | null> {
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(blob);
  try {
    signal.throwIfAborted();
    if (bitmap.width * bitmap.height > 48_000_000) return null;
    const canvas = document.createElement("canvas");
    const side = 16;
    canvas.width = canvas.height = side;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("Image comparison unavailable.");
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, side, side);
    ctx.drawImage(bitmap, 0, 0, side, side);
    const data = ctx.getImageData(0, 0, side, side).data;
    const values = new Float32Array(side * side);
    let avg = 0;
    for (let i = 0; i < values.length; i++) {
      values[i] = 0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2];
      avg += values[i] / values.length;
    }
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      values[i] -= avg;
      sum += values[i] ** 2;
    }
    // Don't promote blank or nearly flat sheets as visual matches.
    if (sum < 16 * values.length) return null;
    return { values, norm: Math.sqrt(sum) };
  } finally {
    bitmap.close();
  }
}
export function sampleDistance(a: Sample, b: Sample) {
  let dot = 0;
  for (let i = 0; i < a.values.length; i++) dot += a.values[i] * b.values[i];
  return Math.max(0, Math.min(1, (1 - dot / (a.norm * b.norm)) / 2));
}
export async function closestPage(
  query: Blob,
  candidates: { id: string; blob: Blob }[],
  signal: AbortSignal,
) {
  const reference = await visualSample(query, signal);
  if (!reference) throw Error("Choose a more detailed page to compare.");
  const found: { id: string; distance: number }[] = [];
  for (const candidate of candidates) {
    signal.throwIfAborted();
    let sample;
    try {
      sample = await visualSample(candidate.blob, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DOMException && error.name === "InvalidStateError") continue;
      throw error;
    }
    if (sample) found.push({ id: candidate.id, distance: sampleDistance(reference, sample) });
  }
  signal.throwIfAborted();
  return found.sort((a, b) => a.distance - b.distance).slice(0, 5);
}
