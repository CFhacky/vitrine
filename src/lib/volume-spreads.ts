import { ExportIssue } from "./export-issue.ts";
import { editedStill } from "./page-rotation.ts";
import { pageDigest } from "./page-digest.ts";
import type { StudioChapter } from "./studio.ts";

export type Spread = [first: string, second: string, direction: "ltr" | "rtl"];

export function validSpreads(ids: string[] | undefined, pairs: Spread[]) {
  if (!ids || !Array.isArray(pairs) || !pairs.length) return false;
  const positions = new Map(ids.map((id, i) => [id, i]));
  const available = new Set(ids);
  return pairs.every(
    (pair) =>
      Array.isArray(pair) &&
      pair.length === 3 &&
      ["ltr", "rtl"].includes(pair[2]) &&
      available.delete(pair[0]) &&
      available.delete(pair[1]) &&
      positions.get(pair[1]) === positions.get(pair[0])! + 1,
  );
}

type Size = { width: number; height: number };
export function spreadSize(a: Size, b: Size) {
  return { width: a.width + b.width, height: Math.max(a.height, b.height) };
}

export function outputPages(chapter: StudioChapter) {
  if (!chapter.spreads?.length) return chapter.pieces;
  const left = new Set(chapter.spreads.map((pair) => pair[0]));
  const right = new Set(chapter.spreads.map((pair) => pair[1]));
  return chapter.pieces.flatMap((piece, i) =>
    right.has(piece.id)
      ? []
      : left.has(piece.id)
        ? [{ ...piece, ...spreadSize(piece, chapter.pieces[i + 1]) }]
        : [piece],
  );
}

export function spreadLookup(chapters: StudioChapter[]) {
  const starts = new Map<string, Spread>();
  const ends = new Set<string>();
  for (const chapter of chapters)
    for (const spread of chapter.spreads ?? []) {
      starts.set(spread[0], spread);
      ends.add(spread[1]);
    }
  return { starts, ends };
}

export async function renderSpread(
  chapter: StudioChapter,
  spread: Spread,
  original: (id: string) => Blob | null,
) {
  const [first, second, direction] = spread;
  const a = chapter.pieces.find((piece) => piece.id === first);
  const b = chapter.pieces.find((piece) => piece.id === second);
  if (!a || !b) throw new ExportIssue("Missing spread page.");
  const { width, height } = spreadSize(a,b);
  if (width * height > 48_000_000 || Math.max(width, height) > 16384)
    throw new ExportIssue("Spread exceeds image limits. Split it or crop the pages before exporting.");
  const canvas = document.createElement("canvas");
  const sources = [];
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new ExportIssue("Could not prepare spread.");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, width, height);
    const left = direction === "ltr" ? a : b;
    for (const piece of [a, b]) {
      const id = piece.id;
      const blob = original(id);
      if (!blob) throw new ExportIssue("Missing spread image. Repair the chapter before exporting.");
      const crop = chapter.crops?.get(id);
      const clockwiseDegrees = chapter.rotations?.get(id);
      const processed =
        clockwiseDegrees || crop ? (await editedStill(blob, clockwiseDegrees, crop)).blob : blob;
      const bitmap = await createImageBitmap(processed);
      try {
        if (bitmap.width !== piece.width || bitmap.height !== piece.height)
          throw new ExportIssue("A page changed. Review this spread before export.");
        ctx.drawImage(bitmap, piece === left ? 0 : left.width, Math.floor((height - bitmap.height) / 2));
      } finally {
        bitmap.close();
      }
      sources.push({
        sha256: await pageDigest(blob),
        crop,
        clockwiseDegrees: clockwiseDegrees ?? 0,
      });
    }
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob?.size) throw new ExportIssue("Could not encode spread.");
    return { width, height, blob, spread: { direction, sources } };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
