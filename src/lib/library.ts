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

export function seriesTitle(title: string): string {
  const cleaned = title
    .replace(/\b(chapter|ch\.?|episode|ep\.?)\s*#?\d+[\s\S]*$/i, "")
    .replace(/\s+[-–—|:]\s*\d+\s*$/, "")
    .replace(/[\s,.:|-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || title).replace(/\s+/g, " ").trim().slice(0, 40) || "Series";
}

function labeledNumber(text: string): number | null {
  const match = text.match(/(?:^|[^\w])(?:chapters?|chaps?|ch|episodes?|ep)[-_\s]*0*(\d{1,5})(?=[^\d]|$)/i);
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number) || number <= 0 || number > 9999) return null;
  return number;
}

export function chapterNumber(url: string, title = ""): number | null {
  let path = url;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    path = url;
  }
  return labeledNumber(path) ?? labeledNumber(` ${title}`);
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
    let path = "";
    try {
      path = decodeURIComponent(parsed.pathname);
    } catch {
      path = parsed.pathname;
    }
    path = path
      .toLowerCase()
      .replace(/\/+$/, "")
      .replace(/(?:^|[^a-z0-9])(?:chapters?|chaps?|ch|episodes?|ep)[-_\s]*\d+/g, "")
      .replace(/[-_]{2,}/g, "-")
      .replace(/\/+$/, "")
      .replace(/[-_]+$/g, "");
    if (!host || path.length < 2) return null;
    return `${host}|${path}`;
  } catch {
    return null;
  }
}

/** One id per series chapter, ignoring trailing slashes and page-URL variants. */
export function chapterId(url: string, title = ""): string | null {
  const stem = seriesStem(url);
  const number = chapterNumber(url, title);
  if (!stem || number === null) return null;
  return `${stem}|${number}`;
}

/**
 * Which chapter a saved picture belongs to.
 * The picture's own title wins, because a crawl can stamp the wrong page address.
 */
export function storedChapterId(piece: { sourcePage: string; title: string; host: string }): string | null {
  const stem = piece.sourcePage ? seriesStem(piece.sourcePage) : null;
  const fromTitle = labeledNumber(` ${piece.title}`);
  if (stem && fromTitle !== null) return `${stem}|${fromTitle}`;
  if (piece.sourcePage) {
    const fromPage = chapterId(piece.sourcePage);
    if (fromPage) return fromPage;
  }
  if (fromTitle !== null && piece.host) return `${piece.host.replace(/^www\./, "").toLowerCase()}||${fromTitle}`;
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

/**
 * When a page already lists the series, return those chapter addresses in reading order.
 * Empty means there is no menu, so the caller should keep walking links.
 */
export function chapterQueue(start: string, follow: readonly string[]): string[] {
  const stem = seriesStem(start);
  const byKey = new Map<string, { url: string; number: number | null; index: number }>();
  const add = (url: string) => {
    if (stem && url !== start && seriesStem(url) !== stem) return;
    const key = canonicalPage(url);
    if (!key || byKey.has(key)) return;
    byKey.set(key, { url, number: chapterNumber(key), index: byKey.size });
  };
  add(start);
  for (const url of follow) add(url);
  const items = [...byKey.values()];
  const numbered = items.filter((item) => item.number !== null);
  if (numbered.length < 3) return [];
  items.sort((a, b) => {
    if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
    if (a.number !== null) return -1;
    if (b.number !== null) return 1;
    return a.index - b.index;
  });
  return items.map((item) => item.url);
}

export function chapterRanges(numbers: number[]): string {
  const sorted = [...new Set(numbers.filter((number) => number > 0))].sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const parts: string[] = [];
  let start = sorted[0] ?? 0;
  let prev = start;
  for (const number of sorted.slice(1)) {
    if (number === prev + 1) {
      prev = number;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = prev = number;
  }
  parts.push(start === prev ? `${start}` : `${start}–${prev}`);
  return parts.join(", ");
}

export function chapterFolder(number: number | null, label: string): string {
  if (number !== null) return `Chapter ${String(number).padStart(3, "0")}`;
  const cleaned = label.replace(/[^\w.-]+/g, " ").trim().replace(/\s+/g, "-").slice(0, 42);
  return cleaned || "Chapter";
}

export function safeSegment(value: string): string {
  return value.replace(/[^\w.-]+/g, " ").trim().replace(/\s+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "item";
}

export function pageFile(index: number, mime: string): string {
  return `${String(index + 1).padStart(3, "0")}.${extensionFor(mime)}`;
}

export function archivePath(series: string, chapter: string, file: string): string {
  return `${safeSegment(series)}/${safeSegment(chapter)}/${file}`;
}

function escapeXml(value: string): string {
  const amp = ["&", "amp;"].join("");
  const lt = ["&", "lt;"].join("");
  const gt = ["&", "gt;"].join("");
  const quot = ["&", "quot;"].join("");
  return value.replaceAll("&", amp).replaceAll("<", lt).replaceAll(">", gt).replaceAll('"', quot);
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
  const number = input.number === null ? "" : `<Number>${input.number}</Number>`;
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
  const unique = [...new Set(numbers.filter((number) => number > 0))].sort((a, b) => a - b);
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
    for (const piece of rows) {
      const track = storedChapterId(piece) || piece.sourcePage || piece.id;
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
      const idNumber = Number(track.slice(track.lastIndexOf("|") + 1));
      const number = track.includes("|") && Number.isFinite(idNumber) && idNumber > 0
        ? idNumber
        : chapterNumber(sourcePage, ordered[0]?.title ?? "");
      const resolved = typeof number === "number" ? number : null;
      const unread = ordered.filter((piece) => !seen.has(piece.id)).length;
      return {
        key: `${shelf.id}\n${track}`,
        shelfId: shelf.id,
        sourcePage,
        track,
        number: resolved,
        label: chapterFolder(resolved, sourcePage),
        pieces: ordered,
        unread,
      };
    });
    chapters.sort((a, b) => {
      if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
      if (a.number !== null && b.number === null) return -1;
      if (a.number === null && b.number !== null) return 1;
      return (a.pieces[0]?.savedAt ?? 0) - (b.pieces[0]?.savedAt ?? 0);
    });
    const numbers = chapters.flatMap((chapter) => (chapter.number === null ? [] : [chapter.number]));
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
