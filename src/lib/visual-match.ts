import { createBitmapDecoder } from "./ocr-decode.ts";

// Evaluate only the selected comparison chapter. Never persist previews or
// fingerprints, and keep just one decoded candidate alive at a time.
const side = 32;
const grid = side / 2;
const limit = 5;
type Layout = { values: Float32Array; norm: number };
type Sample = { full: Layout; crops: Layout[] };

// One readback per image. Average cells on the same grid for the whole
// page and for alternate editions with different outer margins.
function layout(pixels: Float32Array, inset: number): Layout | null {
  const values = new Float32Array(grid * grid);
  const step = (side - 2 * inset) / grid;
  let avg = 0;
  for (let y = 0; y < grid; y++) {
    const row = Math.round(inset + (y + 0.5) * step) - 1;
    for (let x = 0; x < grid; x++) {
      const col = Math.round(inset + (x + 0.5) * step) - 1;
      const i = row * side + col;
      const value = (pixels[i] + pixels[i + 1] + pixels[i + side] + pixels[i + side + 1]) / 4;
      values[grid * y + x] = value;
      avg += value / values.length;
    }
  }
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    values[i] -= avg;
    sum += values[i] ** 2;
  }
  // Don't promote blank or nearly flat sheets as visual matches.
  return sum < 16 * values.length ? null : { values, norm: Math.sqrt(sum) };
}

function sampleContext() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = side;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw Error("Image comparison unavailable.");
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "white";
  return ctx;
}

// Rapid cancel/retry can otherwise start unbounded concurrent decodes.
// Keep the same slot across selection changes and close late bitmaps.
const decodeImage = createBitmapDecoder((blob) => createImageBitmap(blob), 90_000);

export async function visualSample(
  blob: Blob,
  signal: AbortSignal,
  context?: CanvasRenderingContext2D,
): Promise<Sample | null> {
  signal.throwIfAborted();
  const bitmap = await decodeImage(blob, signal);
  try {
    signal.throwIfAborted();
    if (bitmap.width * bitmap.height > 48_000_000) return null;
    const ctx = context ?? sampleContext();
    ctx.fillRect(0, 0, side, side);
    ctx.drawImage(bitmap, 0, 0, side, side);
    const data = ctx.getImageData(0, 0, side, side).data;
    const values = new Float32Array(side * side);
    for (let i = 0; i < values.length; i++) {
      values[i] = 0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2];
    }
    const full = layout(values, 0);
    if (!full) return null;
    const crops = [2, 4, 6].map((inset) => layout(values, inset)).filter((crop) => crop !== null);
    return { full, crops };
  } finally {
    bitmap.close();
  }
}
function distance(a: Layout, b: Layout) {
  let dot = 0;
  for (let i = 0; i < a.values.length; i++) dot += a.values[i] * b.values[i];
  return Math.max(0, Math.min(1, (1 - dot / (a.norm * b.norm)) / 2));
}
// Compare crops to a full page in either direction. Matching two crops
// could hide unrelated borders on both pages and inflate similarity.
export function sampleDistance(a: Sample, b: Sample) {
  let best = distance(a.full, b.full);
  for (const crop of a.crops) best = Math.min(best, distance(crop, b.full));
  for (const crop of b.crops) best = Math.min(best, distance(a.full, crop));
  return best;
}
// Dialog-local identity for visible and pending suggestions. A peer can
// replace a legacy page without assigning a revision. Keep no image bytes
// in React keys and do not invalidate on an unrelated metadata change.
export function createVisualPageKey(blobFor: (id: string) => Blob | null) {
  const serials = new WeakMap<Blob, number>();
  let next = 0;
  return (page: { id: string; imageRevision?: string; width: number; height: number }) => {
    const blob = blobFor(page.id);
    if (blob && !serials.has(blob)) serials.set(blob, ++next);
    return [page.id, page.imageRevision, page.width, page.height, blob && serials.get(blob)];
  };
}

type Candidate = { id: string; blob: Blob };

// Scoped to the open comparison and selected candidate chapter. Blob
// identity changes on replacement, even when a page retains its ID. Never
// retain bitmaps, page names, original bytes or persistent fingerprints.
// Four 16×16 Float32 layouts per page, at most 2 MiB of sample arrays.
export function createVisualIndex() {
  let samples = new WeakMap<Blob, Sample | null>();
  let entries = 0;
  const lookup = async (blob: Blob, signal: AbortSignal, context: CanvasRenderingContext2D) => {
    signal.throwIfAborted();
    const scope = samples;
    const saved = scope.get(blob);
    if (saved !== undefined) return saved;
    const sample = await visualSample(blob, signal, context);
    signal.throwIfAborted();
    if (samples === scope && entries < 512 && !samples.has(blob)) {
      samples.set(blob, sample);
      entries++;
    }
    return sample;
  };
  // WeakMap cannot tell us when obsolete keys were collected. Carry over
  // only live candidates so replacement pages can reuse their slots.
  lookup.retain = (candidates: readonly Candidate[]) => {
    const retained = new WeakMap<Blob, Sample | null>();
    let count = 0;
    for (const { blob } of candidates) {
      if (count === entries) break;
      const saved = samples.get(blob);
      if (saved !== undefined && !retained.has(blob)) {
        retained.set(blob, saved);
        count++;
      }
    }
    samples = retained;
    entries = count;
  };
  return lookup;
}

export async function closestPage(
  query: Blob,
  candidates: readonly Candidate[],
  signal: AbortSignal,
  index: ReturnType<typeof createVisualIndex> | typeof visualSample = visualSample,
  progress?: (checked: number, skipped: number) => void,
) {
  signal.throwIfAborted();
  if ("retain" in index) index.retain(candidates);
  const context = sampleContext();
  const reference = await visualSample(query, signal, context);
  if (!reference) throw Error("Choose a more detailed page to compare.");
  const found: { id: string; distance: number }[] = [];
  let checked = 0;
  let skipped = 0;
  let reported = performance.now();
  for (const candidate of candidates) {
    signal.throwIfAborted();
    let sample;
    try {
      sample = await index(candidate.blob, signal, context);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
    }
    if (!sample) skipped++;
    checked++;
    // Cached lookups run as microtasks. Give Cancel a turn even if the
    // entire chapter was already sampled. Slow decodes already yield.
    const pause = checked % 64 === 0 && checked < candidates.length;
    if (pause || checked === candidates.length || performance.now() - reported >= 250) {
      progress?.(checked, skipped);
      reported = performance.now();
    }
    if (pause) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    if (!sample) continue;
    const score = sampleDistance(reference, sample);
    if (found.length === limit && score >= found[limit - 1].distance) continue;
    found.push({ id: candidate.id, distance: score });
    found.sort((a, b) => a.distance - b.distance);
    if (found.length > limit) found.pop();
  }
  signal.throwIfAborted();
  return found;
}
