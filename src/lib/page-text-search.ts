import { validPageText, type PageText, type TextBox } from "./page-text.ts";
type Page = {
  sourceDigest?: string;
  pageText?: PageText;
};

const clean = (value: string) => value.normalize("NFKC").replace(/\s+/gu, " ").trim();

// Never put text for an older image in the search results, even transiently.
export function indexPageText({ sourceDigest, pageText }: Page) {
  if (!validPageText(pageText) || pageText.digest !== sourceDigest) return null;
  let text = "";
  const ranges: { start: number; end: number; box: TextBox }[] = [];
  for (const box of pageText.boxes) {
    const word = clean(box.text);
    if (!word) continue;
    if (text) text += " ";
    const start = text.length;
    text += word;
    ranges.push({ start, end: text.length, box });
  }
  return text ? { text, ranges, source: pageText.source } : null;
}

type PageIndex = NonNullable<ReturnType<typeof indexPageText>>;

export function pageMatcher(query: string) {
  const term = clean(query);
  if (!term) return null;
  const literal = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  return ({ text, ranges }: PageIndex) => {
    let first = -1;
    let count = 0;
    let position = 0;
    const boxes: TextBox[] = [];
    // Boxes may contain whole lines (PDF) or individual words (OCR). Mark
    // every contributing box once, including phrases spanning several.
    for (const match of text.matchAll(literal)) {
      const start = match.index!;
      if (count === 0) first = start;
      count++;
      const end = start + match[0].length;
      while (position < ranges.length && ranges[position].start < end) {
        const range = ranges[position++];
        if (range.end > start) boxes.push(range.box);
      }
    }
    if (!count) return null;
    const last = first + term.length;
    const before = (first > 52 ? "…" : "") + text.slice(Math.max(0, first - 52), first);
    const after = text.slice(last, last + 52) + (last + 52 < text.length ? "…" : "");
    return { before, match: text.slice(first, last), after, count, boxes };
  };
}
