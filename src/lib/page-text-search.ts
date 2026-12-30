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
    if (!box) return null; // Array.every skips holes in malformed layers.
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

// Scope normalized text to an open search dialog. A chapter OCR save
// replaces one layer and publishes the same objects for untouched pages.
// Never share indexes by ID or digest: the same image can have new text
// or different box coordinates, including corrections from another tab.
export function createPageTextIndexer() {
  const cache = new WeakMap<PageText, { digest: string; raw: string[]; index: PageIndex }>();
  return (page: Page) => {
    const layer = page.pageText;
    if (!layer) return null;
    if (layer.digest !== page.sourceDigest) {
      cache.delete(layer);
      return null;
    }
    const previous = cache.get(layer);
    // Imported layers aren't frozen. Keep validation and reject reuse if
    // the underlying text, box references, or source have changed in place.
    if (
      previous &&
      previous.digest === page.sourceDigest &&
      previous.index.source === layer.source &&
      validPageText(layer) &&
      previous.raw.length === layer.boxes.length &&
      previous.raw.every(
        (text, i) =>
          layer.boxes[i] === previous.index.ranges[i]?.box && layer.boxes[i]?.text === text,
      )
    )
      return previous.index;
    const index = indexPageText(page);
    if (index)
      cache.set(layer, { digest: layer.digest, raw: layer.boxes.map((box) => box.text), index });
    else cache.delete(layer);
    return index;
  };
}

export function pageMatcher(query: string) {
  const term = clean(query);
  if (!term) return null;
  // OCR and PDF extractors can split an unspaced word into individual
  // glyphs. Permit a single normalized space only between Han or kana.
  // Keep explicit query spaces, punctuation and alphabetic words literal.
  const glyph = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/u;
  let pattern = "";
  let previousGlyph = false;
  let allGlyphs = true;
  for (const char of term) {
    const currentGlyph = glyph.test(char);
    if (!currentGlyph) allGlyphs = false;
    if (currentGlyph && previousGlyph) pattern += " ?";
    pattern += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    previousGlyph = currentGlyph;
  }
  const literal = new RegExp(pattern, "giu");
  return ({ text, ranges }: PageIndex) => {
    // A long, near-identical sequence otherwise makes the optional-space
    // matcher retry every prefix at every glyph. For a Han/kana-only term
    // a compact literal miss is conclusive, with no case conversion needed.
    if (allGlyphs && term.length >= 16 && !text.replace(/ /g, "").includes(term)) return null;
    let first = -1,
      last = -1;
    let count = 0;
    let position = 0;
    const boxes: TextBox[] = [];
    // Boxes may contain whole lines (PDF) or individual words (OCR). Mark
    // every contributing box once, including phrases spanning several.
    for (const match of text.matchAll(literal)) {
      const start = match.index!;
      const end = start + match[0].length;
      if (count === 0) {
        first = start;
        last = end;
      }
      count++;
      while (position < ranges.length && ranges[position].start < end) {
        const range = ranges[position++];
        if (range.end > start) boxes.push(range.box);
      }
    }
    if (!count) return null;
    // Keep UTF-16 offsets for highlight ranges, extending the snippet
    // by one unit when its edge would split a supplementary character.
    let left = Math.max(0, first - 52),
      right = Math.min(text.length, last + 52);
    if (left > 0 && /[\uDC00-\uDFFF]/.test(text[left])) left--;
    if (right < text.length && /[\uDC00-\uDFFF]/.test(text[right])) right++;
    const before = (left ? "…" : "") + text.slice(left, first);
    const after = text.slice(last, right) + (right < text.length ? "…" : "");
    return { before, match: text.slice(first, last), after, count, boxes };
  };
}
