const EXT: Record<string, string> = {
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/jpeg": "jpg",
};

function extensionFor(mime: string): string {
  return EXT[mime.split(";")[0]?.trim() || ""] ?? "jpg";
}

export type LibraryPiece = {
  id: string;
  imageRevision?: string;
  shelfId: string;
  title: string;
  sourcePage: string;
  host: string;
  savedAt: number;
  order: number;
  mime: string;
  width: number;
  height: number;
};

export type Chapter = {
  key: string;
  shelfId: string;
  sourcePage: string;
  track: string;
  number: number | null;
  label: string;
  pieces: LibraryPiece[];
  unread: number;
};

export type Series = {
  shelfId: string;
  name: string;
  chapters: Chapter[];
  gaps: number[];
  unread: number;
  coverId: string | null;
  addedToday: number;
};

// Keep the printed token apart from its numeric sort key: 12.1 and 12.10
// may be distinct releases even though Number() makes them equal.
const numbered = /(?:^|[^a-z0-9])(?:chapters?|chaps?|ch|episodes?|ep)\.?[-_\s#]*(\d{1,5}(?:\.\d+)?)(?:[-_]?([a-z])|[-_\s]+(extra|bonus|omake|special|revised)(?:[-_\s]+(\d+))?)?(?=$|[^a-z0-9])/i;
const standalone = /(?:^|[^a-z0-9])(special|extra|omake|bonus|one[-_ ]?shot|prologue|epilogue)(?:[-_\s#]*(\d+))?(?=(?:\.html?)?\/?$|[\s,]+(?:image|page)\s+\d+| \| )/i;

function tokenIn(text: string): string | null {
  const match = numbered.exec(text);
  if (match?.[1]) {
    const value = match[1].replace(/^0+(?=\d)/, "");
    return value + (match[2]?.toUpperCase() ?? "") +
      (match[3] ? "-" + match[3].toLowerCase() + (match[4] ? "-" + match[4] : "") : "");
  }
  const extra = standalone.exec(text);
  return extra?.[1] ? extra[1].toLowerCase().replace(/^one[-_ ]?shot$/, "one-shot") +
    (extra[2] ? "-" + extra[2] : "") : null;
}

function pathOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url;
  }
}

function tokenNumber(token: string): number | null {
  const value = Number.parseFloat(token);
  return Number.isFinite(value) ? value : null;
}

function releaseLabel(token: string): string {
  const label = token.replace(/-/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  return tokenNumber(token) === null ? label : "Chapter " + label;
}

export function chapterLabel(url: string, title = ""): string | null {
  const token = tokenIn(pathOf(url)) ?? tokenIn(title);
  return token ? releaseLabel(token) : null;
}

export function seriesTitle(title: string): string {
  const match = numbered.exec(title) ?? standalone.exec(title);
  const cleaned = (match ? title.slice(0, match.index) : title)
    .replace(/\s+[-|:]\s*\d+\s*$/, "")
    .replace(/[\s,.:|-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || title).replace(/\s+/g, " ").trim().slice(0, 40) || "Series";
}

export function chapterNumber(url: string, title = ""): number | null {
  return tokenNumber(tokenIn(pathOf(url)) ?? tokenIn(title) ?? "");
}

/** Scanlation inserts: a wide donation banner, or the small staff card that opens a chapter. Story pages, sliced strips, and double-page spreads stay. */
export function isCreditPage(width: number, height: number, _label = ""): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 40 || height < 40) return false;
  const ratio = width / height;
  if (ratio >= 1.55 && height >= 600) return true;
  const staff = width >= 960 && width <= 1040 && height >= 1300 && height <= 1380 && ratio < 0.85;
  return staff;
}

/** Donation banner, staff card, white promo, square notice card, narrow vertical promo, or a support-strip insert. Story pages and spreads stay. */
export function isCreditInsert(width: number, height: number, label = "", light = 0, strip = 0, brand = 0): boolean {
  if (isCreditPage(width, height, label)) return true;
  if (light >= 0.78 && height >= 600) return true;
  if (light >= 0.68 && strip >= 0.88 && height >= 600) return true;
  const ratio = width / Math.max(height, 1);
  if (ratio >= 0.97 && ratio <= 1.03 && height >= 600) return true;
  if (ratio <= 0.58 && height >= 1200 && height <= 2200) return true;
  if (brand >= 0.04 && height >= 400) return true;
  return false;
}

export function pageIndex(label: string): number | null {
  if (!label) return null;
  const match = label.match(/\b(?:image|page)\s+0*(\d{1,5})\b/i);
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number) || number <= 0 || number > 9999) return null;
  return number;
}

/** Host plus the series path, with the chapter token removed. */
export function seriesStem(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.host.replace(/^www\./, "").toLowerCase();
    const raw = pathOf(url).toLowerCase().replace(/\/+$/, "");
    const path = raw
      .replace(numbered.test(raw) ? numbered : standalone, "")
      .replace(/[-_]{2,}/g, "-")
      .replace(/\/+$/, "")
      .replace(/[-_]+$/g, "");
    if (!host) return null;
    if (path.length < 2) return tokenIn(raw) ? host + "|" : null;
    return `${host}|${path}`;
  } catch {
    return null;
  }
}

/** One id per series chapter, ignoring trailing slashes and page-URL variants. */
export function chapterId(url: string, title = ""): string | null {
  const stem = seriesStem(url);
  const token = tokenIn(pathOf(url)) ?? tokenIn(title);
  if (!stem || !token) return null;
  return stem + "|" + token;
}

/** Titles repair incorrectly stamped page URLs, except where the title drops
 * a more precise release suffix from the URL (e.g. Chapter 12 for 12.5). */
export function storedChapterId(piece: { sourcePage: string; title: string; host: string }): string | null {
  return resolveChapter(piece, parseSource(piece.sourcePage));
}

function parseSource(sourcePage: string) {
  return {
    stem: sourcePage ? seriesStem(sourcePage) : null,
    urlToken: tokenIn(pathOf(sourcePage)),
  };
}

function resolveChapter(
  piece: { title: string; host: string },
  { stem, urlToken }: ReturnType<typeof parseSource>,
): string | null {
  const titleToken = tokenIn(piece.title);
  const token = urlToken && (!titleToken || tokenNumber(urlToken) === null ||
    (tokenNumber(urlToken) === tokenNumber(titleToken) && urlToken.length >= titleToken.length) ||
    (urlToken.startsWith(titleToken) && !/^\d/.test(urlToken.slice(titleToken.length))))
    ? urlToken : titleToken;
  if (!token) return null;
  if (stem) return stem + "|" + token;
  if (piece.host) return piece.host.replace(/^www\./, "").toLowerCase() + "||" + token;
  return null;
}

export function canonicalPage(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    return parsed.href;
  } catch {
    return url;
  }
}

function compareTokens(a: string, b: string): number {
  const rank = (token: string) => /^prologue(?:-\d+)?$/.test(token) ? -1 : tokenNumber(token) ?? Infinity;
  return rank(a) - rank(b) || a.localeCompare(b, "en", { numeric: true });
}

/** A single next link is enough. Empty means discovery was inconclusive. */
export function chapterQueue(start: string, follow: readonly string[]): string[] {
  const stem = seriesStem(start);
  const releases = new Map<string, string>();
  for (const url of [start, ...follow]) {
    if (seriesStem(url) !== stem) continue;
    const token = tokenIn(pathOf(url));
    if (token && !releases.has(token)) releases.set(token, url);
  }
  if (releases.size < 2 && releases.has(tokenIn(pathOf(start)) ?? "")) return [];
  return [...releases].sort(([a], [b]) => compareTokens(a, b)).map(([, url]) => url);
}

/** Match the complete identifier, including distinct decimal and lettered editions. */
export function parseRelease(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  if (/^\d{1,5}(?:\.\d+)?(?:[-_]?[a-z]|[-_ ]+(?:extra|bonus|omake|special|revised)(?:[-_ ]+\d+)?)?$/i.test(text))
    return tokenIn("chapter-" + text);
  if (/^(?:special|extra|omake|bonus|one[-_ ]?shot|prologue|epilogue)(?:[-_ #]*\d+)?$/i.test(text))
    return tokenIn(text);
  throw new Error("Use a release such as 0, 12.10, 12B, Prologue or Extra 2.");
}

export function chaptersInRange(urls: readonly string[], from: number | string | null, to: number | string | null): string[] {
  if (from === null && to === null) return [...urls];
  if (from !== null && to !== null && compareTokens(String(from), String(to)) > 0)
    throw new Error("From must come before or match To.");
  return urls.filter((url) => {
    const token = tokenIn(pathOf(url));
    return token !== null && (from === null || compareTokens(token, String(from)) >= 0)
      && (to === null || compareTokens(token, String(to)) <= 0);
  });
}

export function newReleases(menu: readonly string[], saved: readonly Chapter[]): string[] {
  const ids = new Set(saved.map((chapter) => chapter.track));
  const highest = saved.reduce((latest, chapter) => Math.max(latest, chapter.number ?? -1), -1);
  return menu.filter((url) => {
    const id = chapterId(url);
    if (ids.has(id || url)) return false;
    const token = tokenIn(pathOf(url));
    if (!token) return false;
    // Also discover late extras and decimal inserts below the newest whole chapter.
    return !/^\d+$/.test(token) || Number(token) > highest;
  });
}

export function chapterRanges(numbers: number[]): string {
  const sorted = [...new Set(numbers.filter((number) => number >= 0))].sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const parts: string[] = [];
  let start = sorted[0] ?? 0;
  let prev = start;
  for (const number of sorted.slice(1)) {
    if (Number.isInteger(prev) && number === prev + 1) {
      prev = number;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = prev = number;
  }
  parts.push(start === prev ? `${start}` : `${start}–${prev}`);
  return parts.join(", ");
}

function printedRelease(number: number, label: string): string {
  const token = tokenIn(label);
  return token && tokenNumber(token) === number ? token : String(number);
}

export function chapterFolder(number: number | null, label: string, digits = 3): string {
  if (number !== null) {
    const value = printedRelease(number, label);
    return "Chapter " + value.replace(/^\d+/, (whole) => whole.padStart(digits, "0"));
  }
  const cleaned = label.replace(/[^\w.-]+/g, " ").trim().replace(/\s+/g, "-").slice(0, 42);
  return cleaned || "Chapter";
}

export function safeSegment(value: string, reservedBytes = 4): string {
  const characters = Array.from(value.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, "-")).slice(0, 64);
  // 64 supplementary letters can exceed a 255-byte directory entry.
  // Reserve room for the optional .pdf suffix and keep code points intact.
  const encoder = new TextEncoder();
  const budget = Math.max(4, 255 - reservedBytes);
  while (encoder.encode(characters.join("")).length > budget) characters.pop();
  const clean = characters.join("").replace(/^[.-]+|[.-]+$/g, "") || "item";
  if (!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) return clean;
  return encoder.encode(clean).length < budget ? "_" + clean : safeSegment("_" + clean, reservedBytes);
}

// Keep the unique part number and the chapter range when shortening a title.
export function pdfPartName(sequence: number, title: string, ending: string, chapterCount = 0) {
  const order = String(sequence).padStart(Math.max(4, String(chapterCount).length), "0") + "-";
  const suffix = ending + ".pdf";
  const reserve = new TextEncoder().encode(order + suffix).length;
  return order + (title ? safeSegment(title, reserve) : "") + suffix;
}

export function pageFile(index: number, mime: string, pageCount = 0): string {
  return `${String(index + 1).padStart(Math.max(3, String(pageCount).length), "0")}.${extensionFor(mime)}`;
}

// Export the resolved chapter, including title corrections and URL aliases.
// Retain only selected IDs and preserve the caller's page order for Studio.
export function groupArchivePages<T extends LibraryPiece, C extends Chapter>(pages: T[], chapters: C[]) {
  const placements = new Map<string, C | undefined>();
  for (const page of pages) placements.set(page.id, undefined);
  for (const chapter of chapters) {
    for (const page of chapter.pieces) {
      if (placements.has(page.id)) placements.set(page.id, chapter);
    }
  }
  const groups = new Map<string, { chapter: C | undefined; group: T[] }>();
  for (const page of pages) {
    const chapter = placements.get(page.id);
    // Dropped files without a shelf chapter keep their original grouping.
    const key = chapter?.key ?? `${page.shelfId}\n${page.sourcePage || page.id}`;
    const found = groups.get(key);
    if (found) found.group.push(page);
    else groups.set(key, { chapter, group: [page] });
  }
  return groups;
}

export function archivePath(series: string, chapter: string, file: string): string {
  return `${safeSegment(series)}/${safeSegment(chapter)}/${file}`;
}

function escapeXml(value: string): string {
  const amp = ["&", "amp;"].join("");
  const lt = ["&", "lt;"].join("");
  const gt = ["&", "gt;"].join("");
  const quot = ["&", "quot;"].join("");
  // XML 1.0 excludes most C0 controls, unpaired surrogates, U+FFFE and U+FFFF.
  // Keep valid supplementary characters intact, including non-BMP names.
  return value.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "�")
    .replaceAll("&", amp).replaceAll("<", lt).replaceAll(">", gt).replaceAll('"', quot);
}

export function comicInfo(input: {
  series: string;
  number: number | null;
  title: string;
  pageCount: number;
  web: string;
  pageWidth: number;
  pageHeight: number;
}): string {
  const number = input.number === null ? "" : `<Number>${escapeXml(printedRelease(input.number, input.title))}</Number>`;
  return `<?xml version="1.0"?>
<ComicInfo>
  <Series>${escapeXml(input.series)}</Series>
  ${number}
  <Title>${escapeXml(input.title)}</Title>
  <PageCount>${input.pageCount}</PageCount>
  <Web>${escapeXml(input.web)}</Web>
  <Pages><Page Image="0" Type="FrontCover" ImageWidth="${input.pageWidth}" ImageHeight="${input.pageHeight}" /></Pages>
</ComicInfo>
`;
}

function startOfToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

export function chapterGaps(numbers: number[]): number[] {
  const unique = [...new Set(numbers.filter((number) => Number.isInteger(number) && number >= 0))].sort((a, b) => a - b);
  if (unique.length < 2) return [];
  const gaps: number[] = [];
  for (let index = 1; index < unique.length; index += 1) {
    const prev = unique[index - 1] ?? 0;
    const next = unique[index] ?? prev;
    for (let missing = prev + 1; missing < next && gaps.length < 12; missing += 1) gaps.push(missing);
  }
  return gaps;
}

export function buildLibrary(
  pieces: LibraryPiece[],
  shelves: { id: string; name: string }[],
  seen: ReadonlySet<string>,
  unsortedId: string,
): Series[] {
  const today = startOfToday();
  const byShelf = new Map<string, LibraryPiece[]>();
  for (const piece of pieces) {
    if (piece.shelfId === unsortedId) continue;
    const list = byShelf.get(piece.shelfId);
    if (list) list.push(piece);
    else byShelf.set(piece.shelfId, [piece]);
  }
  const series: Series[] = [];
  for (const shelf of shelves) {
    const rows = byShelf.get(shelf.id);
    if (!rows || rows.length === 0) continue;
    const groups = new Map<string, LibraryPiece[]>();
    // Many pages share a URL. Only reuse its parsed parts: the title may
    // correct a mislabelled chapter and the fallback host is page-specific.
    const sources = new Map<string, ReturnType<typeof parseSource>>();
    for (const piece of rows) {
      let source = sources.get(piece.sourcePage);
      if (!source) {
        source = parseSource(piece.sourcePage);
        sources.set(piece.sourcePage, source);
      }
      const track = resolveChapter(piece, source) || piece.sourcePage || piece.id;
      const group = groups.get(track);
      if (group) group.push(piece);
      else groups.set(track, [piece]);
    }
    const chapters: Chapter[] = [...groups.entries()].map(([track, group]) => {
      const ordered = [...group].sort((a, b) => {
        const left = pageIndex(a.title);
        const right = pageIndex(b.title);
        if (left !== null && right !== null && left !== right) return left - right;
        if (left !== null && right === null) return -1;
        if (left === null && right !== null) return 1;
        return a.order - b.order || a.savedAt - b.savedAt;
      });
      const sourcePage = ordered.find((piece) => piece.sourcePage)?.sourcePage || track;
      const token = track.includes("|") ? track.slice(track.lastIndexOf("|") + 1) : tokenIn(pathOf(sourcePage));
      const resolved = token ? tokenNumber(token) : null;
      const unread = ordered.filter((piece) => !seen.has(piece.id)).length;
      return {
        key: `${shelf.id}\n${track}`,
        shelfId: shelf.id,
        sourcePage,
        track,
        number: resolved,
        label: token ? releaseLabel(token) : chapterFolder(resolved, sourcePage),
        pieces: ordered,
        unread,
      };
    });
    // Group assembled books by import, then use their explicit reading order.
    // Natural numbering remains the order for ordinary, non-assembled chapters.
    const bookPosition = (ch: Chapter) => /^archive:\/\/local\/([^/]+)\/position-(\d+)\//.exec(ch.sourcePage);
    const bookDates = new Map<string,number>();
    for (const ch of chapters) {
      const book = bookPosition(ch)?.[1];
      if (book) bookDates.set(book,Math.min(bookDates.get(book) ?? Infinity,ch.pieces[0].savedAt));
    }
    chapters.sort((a, b) => {
      const x = bookPosition(a), y = bookPosition(b);
      if (x && y) return bookDates.get(x[1])! - bookDates.get(y[1])! ||
        x[1].localeCompare(y[1]) || Number(x[2]) - Number(y[2]);
      if (x || y) return x ? 1 : -1;
      const left = a.track.split("|").at(-1) ?? "";
      const right = b.track.split("|").at(-1) ?? "";
      return compareTokens(left, right) || (a.pieces[0]?.savedAt ?? 0) - (b.pieces[0]?.savedAt ?? 0);
    });
    const numbers = chapters.flatMap((chapter) =>
      chapter.number !== null && /^\d+$/.test(chapter.track.split("|").at(-1) ?? "") ? [chapter.number] : []);
    series.push({
      shelfId: shelf.id,
      name: shelf.name,
      chapters,
      gaps: chapterGaps(numbers),
      unread: chapters.reduce((sum, chapter) => sum + chapter.unread, 0),
      coverId: chapters[0]?.pieces[0]?.id ?? null,
      addedToday: rows.filter((piece) => piece.savedAt >= today).length,
    });
  }
  series.sort((a, b) => b.addedToday - a.addedToday || a.name.localeCompare(b.name));
  return series;
}

