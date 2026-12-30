export type TextBox = { text: string; x: number; y: number; w: number; h: number };
export type PageText = { digest: string; source: "pdf" | "ocr"; boxes: TextBox[] };

export function validPageText(value: unknown): value is PageText {
  if (!value || typeof value !== "object") return false;
  const { digest, source, boxes } = value as PageText;
  return (
    typeof digest === "string" &&
    /^[a-f0-9]{64}$/.test(digest) &&
    (source === "pdf" || source === "ocr") &&
    Array.isArray(boxes) &&
    boxes.length > 0 &&
    boxes.length <= 5000 &&
    boxes.every((box) => {
      if (!box || typeof box !== "object") return false;
      const { text, x, y, w, h } = box;
      return (
        typeof text === "string" &&
        text.length <= 512 &&
        text.trim().length > 0 &&
        [x, y, w, h].every(Number.isFinite) &&
        x >= 0 &&
        y >= 0 &&
        w > 0 &&
        h > 0 &&
        x + w <= 1.0000001 &&
        y + h <= 1.0000001
      );
    })
  );
}

export function addTextBox(
  boxes: TextBox[],
  text: string,
  left: number,
  top: number,
  right: number,
  bottom: number,
) {
  if (boxes.length >= 5000 || ![left, top, right, bottom].every(Number.isFinite)) return;
  const x = Math.max(0, left),
    y = Math.max(0, top);
  const w = Math.min(1, right) - x,
    h = Math.min(1, bottom) - y;
  text = text.slice(0, 512).trim();
  if (text && w > 0 && h > 0) boxes.push({ text, x, y, w, h });
}
