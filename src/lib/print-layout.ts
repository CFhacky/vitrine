import { PageSizes } from "pdf-lib";

export const PAPERS = {
  A4: "A4 · 210 × 297 mm",
  A5: "A5 · 148 × 210 mm",
  A6: "A6 · 105 × 148 mm",
  B5: "ISO B5 · 176 × 250 mm",
  B6: "ISO B6 · 125 × 176 mm",
  Digest: "Digest · 5½ × 8½ in",
  Trade: "Trade · 6 × 9 in",
  JISB5: "JIS B5 · 182 × 257 mm",
  JISB6: "JIS B6 · 128 × 182 mm",
  Comic: "Comic · 6⅝ × 10¼ in",
  Letter: "US Letter · 8½ × 11 in",
};

// Keep the ISO keys and their rounded PDF dimensions unchanged in saved
// volumes. JIS trim sizes are different even when the B number matches.
const sheets = {
  ...PageSizes,
  Digest: [5.5 * 72, 8.5 * 72],
  Trade: [6 * 72, 9 * 72],
  JISB5: [(182 * 72) / 25.4, (257 * 72) / 25.4],
  JISB6: [(128 * 72) / 25.4, (182 * 72) / 25.4],
  Comic: [6.625 * 72, 10.25 * 72],
} as const;

export const GUTTERS = [5, 10, 15] as const;
export const MARGINS_MM = [0, 5, 10, 15, 20, 25] as const;
export type PrintPreset = {
  paper: keyof typeof PAPERS;
  binding?: { side: "left" | "right"; extraMm: (typeof GUTTERS)[number] };
  orientation: "portrait" | "landscape" | "auto";
  marginMm: (typeof MARGINS_MM)[number];
};

export function isPrintPreset(value: unknown): value is PrintPreset {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const print = value as PrintPreset;
  return (
    typeof print.paper === "string" &&
    Object.hasOwn(PAPERS, print.paper) &&
    (print.binding === undefined ||
      (!!print.binding &&
        ["left", "right"].includes(print.binding.side) &&
        GUTTERS.includes(print.binding.extraMm))) &&
    ["portrait", "landscape", "auto"].includes(print.orientation) &&
    MARGINS_MM.includes(print.marginMm)
  );
}

// PDF user units are points (72 per inch). Only the sheet orientation changes.
// The embedded artwork keeps its aspect ratio and all four edges.
export function printPlacement(width: number, height: number, print?: PrintPreset, pageIndex = 0) {
  if (![width, height].every((n) => Number.isFinite(n) && n > 0))
    throw Error("A page has invalid dimensions. Check its image before exporting.");
  if (print === undefined) {
    return { sheetWidth: width, sheetHeight: height, draw: { x: 0, y: 0, width, height }, ppi: 72 };
  }
  if (!isPrintPreset(print)) throw Error("Invalid PDF print settings.");
  const landscape =
    print.orientation === "landscape" || (print.orientation === "auto" && width > height);
  const [short, long] = sheets[print.paper];
  const [sheetWidth, sheetHeight] = landscape ? [long, short] : [short, long];
  const margin = (print.marginMm * 72) / 25.4;
  // Duplex spreads reserve the binding edge on alternating sides. Index
  // across the entire volume, including any generated front and back pages.
  const gutter = ((print.binding?.extraMm ?? 0) * 72) / 25.4;
  const left = (print.binding?.side === "left") === (pageIndex % 2 === 0);
  const scale = Math.min(
    (sheetWidth - 2 * margin - gutter) / width,
    (sheetHeight - 2 * margin) / height,
  );
  const draw = {
    x: (sheetWidth - width * scale + (left ? gutter : -gutter)) / 2,
    y: (sheetHeight - height * scale) / 2,
    width: width * scale,
    height: height * scale,
  };
  return { sheetWidth, sheetHeight, draw, ppi: 72 / scale };
}
