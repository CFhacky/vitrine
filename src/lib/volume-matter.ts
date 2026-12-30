import { ExportIssue } from "./export-issue.ts";
export type Matter = { front: string; back: string };
export const MATTER_LIMIT = 360;
export const MATTER_WIDTH = 1600;
export const MATTER_HEIGHT = 2400;

export function validMatter(value: unknown): value is Matter {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const { front, back } = value as Matter;
  return [front, back].every(
    (text) =>
      typeof text === "string" &&
      text.length <= MATTER_LIMIT &&
      text.split(/\r\n?|\n/).length <= 16,
  );
}

export function matterLines(text: string, fits: (line: string) => boolean) {
  const lines: string[] = [];
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const paragraph of text.trim().split(/\r\n?|\n/)) {
    let line = "";
    for (const word of paragraph.trim().split(/\s+/)) {
      const combined = line ? line + " " + word : word;
      if (fits(combined)) {
        line = combined;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const { segment } of graphemes.segment(word)) {
        if (line && !fits(line + segment)) {
          lines.push(line);
          line = "";
        }
        line += segment;
      }
    }
    lines.push(line);
  }
  return lines;
}

// Preview and export use the same local fonts.
export function drawMatter(canvas: HTMLCanvasElement, text: string) {
  canvas.width = MATTER_WIDTH;
  canvas.height = MATTER_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new ExportIssue("A canvas is required to create volume text pages.");
  ctx.fillStyle = "#f7f3e9";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#9e7d4a";
  ctx.lineWidth = 3;
  ctx.strokeRect(100, 100, 1400, 2200);
  ctx.fillStyle = "#1c1915";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let size = 104; size >= 28; size -= 4) {
    ctx.font = size + "px Georgia, serif";
    const fits = (line: string) => ctx.measureText(line).width <= 1220;
    const lines = matterLines(text, fits);
    const step = size * 1.45;
    if (step * lines.length > 1920 || !lines.every(fits)) continue;
    lines.forEach((line, index) =>
      ctx.fillText(line, 800, 1200 + (index - (lines.length - 1) / 2) * step),
    );
    return;
  }
  throw new ExportIssue("Shorten the text on this page before exporting.");
}

export async function createMatterPage(text: string) {
  const canvas = document.createElement("canvas");
  try {
    drawMatter(canvas, text);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob?.size) throw new ExportIssue("Could not render the volume text page.");
    return blob;
  } finally {
    canvas.width = canvas.height = 0;
  }
}
