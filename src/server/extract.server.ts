import { parse, type HTMLElement } from "node-html-parser";
import type { GatheredImage, GatherResult } from "../lib/gather-types.ts";
import { siteHost } from "../lib/gather-types.ts";

const SKIP =
  /(?:favicon|sprite|spacer|pixel|1x1|blank\.gif|tracking|analytics|badge|emoji|wp-includes\/|gravatar|\/icons?(?:\/|$)|icon-\d|spinner|loading\.gif|ko-fi|cup-border|\/cropped-)/i;

const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|avif)(?:$|\?)/i;

const SKIP_FOLLOW =
  /\/(?:login|log-in|signin|sign-in|signup|sign-up|register|account|cart|checkout|wp-admin|wp-login|xmlrpc|cdn-cgi|feed|search)(?:\/|$)/i;

const NEXT_TEXT = /^(?:next|older|newer)(?:\s+page)?$|^page\s+\d+$|^[»›→]$/i;

const PICTURE_LIMIT = 200;
const FOLLOW_LIMIT = 400;

type Candidate = GatheredImage & { score: number; order: number };

function clean(value: string, max: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function resolveUrl(value: string, base: URL): string | null {
  const trimmed = value.trim();
  if (!trimmed || /^(?:data|blob|javascript):/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function largestSrcset(value: string): string | null {
  let best: string | null = null;
  let bestScore = -1;
  for (const part of value.split(",")) {
    const bits = part.trim().split(/\s+/);
    const candidate = bits[0];
    if (!candidate) continue;
    const desc = bits[1] || "";
    let score = 1;
    if (desc.endsWith("w")) score = Number.parseInt(desc, 10) || 1;
    else if (desc.endsWith("x")) score = Math.round((Number.parseFloat(desc) || 1) * 1000);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

function isNumberedPage(alt: string): boolean {
  return /\b(?:image|page)\s+\d{1,5}\b/i.test(alt);
}

function skipped(url: string, alt = ""): boolean {
  if (isNumberedPage(alt)) return false;
  if (/\.(?:svg|ico)(?:$|\?)/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return SKIP.test(`${parsed.pathname}${parsed.search}`);
  } catch {
    return true;
  }
}

export function extractPage(html: string, pageUrl: string): GatherResult {
  const root = parse(html);
  const page = new URL(pageUrl);
  const baseHref = root.querySelector("base")?.getAttribute("href");
  const base = baseHref ? new URL(baseHref, page) : page;
  const found = new Map<string, Candidate>();

  const add = (candidate: Omit<Candidate, "order"> | null) => {
    if (!candidate || skipped(candidate.url, candidate.alt)) return;
    const prev = found.get(candidate.url);
    if (prev) {
      if (candidate.score > prev.score) found.set(candidate.url, { ...candidate, order: prev.order });
      return;
    }
    found.set(candidate.url, { ...candidate, order: found.size });
  };

  const metaContent = (el: HTMLElement) => el.getAttribute("content") || "";

  for (const el of root.querySelectorAll("meta")) {
    const key = (el.getAttribute("property") || el.getAttribute("name") || "").toLowerCase();
    const content = metaContent(el);
    if (!content) continue;
    if (key === "og:image" || key === "og:image:url" || key === "og:image:secure_url") {
      const url = resolveUrl(content, base);
      if (url) add({ url, alt: "", kind: "share", score: 100 });
    } else if (key === "twitter:image" || key === "twitter:image:src") {
      const url = resolveUrl(content, base);
      if (url) add({ url, alt: "", kind: "share", score: 96 });
    }
  }

  for (const el of root.querySelectorAll('link[rel="image_src"]')) {
    const url = resolveUrl(el.getAttribute("href") || "", base);
    if (url) add({ url, alt: "", kind: "share", score: 90 });
  }

  for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      collectJsonImages(JSON.parse(script.text), (value) => {
        const url = resolveUrl(value, base);
        if (url) add({ url, alt: "", kind: "share", score: 80 });
      });
    } catch {
      // Ignore broken JSON-LD blocks.
    }
  }

  for (const el of root.querySelectorAll("img")) {
    const alt = clean(el.getAttribute("alt") || "", 180);
    const srcset = largestSrcset(el.getAttribute("data-srcset") || el.getAttribute("srcset") || "");
    const srcAttr = (el.getAttribute("src") || "").trim();
    const lazyAttr =
      el.getAttribute("data-src") ||
      el.getAttribute("data-lazy-src") ||
      el.getAttribute("data-original") ||
      el.getAttribute("data-url") ||
      "";
    const resolvedSrc = srcAttr ? resolveUrl(srcAttr, base) : null;
    const srcIsPlaceholder = !resolvedSrc || skipped(resolvedSrc, "");
    const raw = srcset || (lazyAttr && srcIsPlaceholder ? lazyAttr : srcAttr || lazyAttr);
    const url = resolveUrl(raw, base);
    if (!url) continue;
    const width = Number.parseInt(el.getAttribute("width") || "", 10);
    const height = Number.parseInt(el.getAttribute("height") || "", 10);
    if (
      !isNumberedPage(alt) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0 &&
      width < 80 &&
      height < 80
    ) {
      continue;
    }
    const area = Number.isFinite(width) && Number.isFinite(height) ? width * height : 0;
    add({
      url,
      alt,
      kind: "page",
      score: 40 + Math.min(50, Math.round(area / 20_000)),
    });
  }

  let links = 0;
  for (const el of root.querySelectorAll("a[href]")) {
    if (links >= PICTURE_LIMIT) break;
    const href = el.getAttribute("href") || "";
    if (!IMAGE_EXT.test(href)) continue;
    const url = resolveUrl(href, base);
    if (!url) continue;
    links += 1;
    add({ url, alt: clean(el.text || "", 180), kind: "link", score: 12 });
  }

  const images = dedupeCandidates(found.values())
    .slice(0, PICTURE_LIMIT)
    .map(({ url, alt, kind }) => ({ url, alt, kind }));

  const title = clean(
    metaValue(root, "og:title") || root.querySelector("title")?.text || siteHost(page.href),
    140,
  );
  const siteName = clean(metaValue(root, "og:site_name") || siteHost(page.href), 80);
  const credit = clean(metaValue(root, "author") || metaValue(root, "article:author"), 120);

  return {
    pageUrl: page.href,
    title,
    siteName,
    host: siteHost(page.href),
    credit: /^https?:/i.test(credit) ? "" : credit,
    images,
    follow: listFollowLinks(html, page.href),
  };
}

function parentDir(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  parts.pop();
  if (parts.length === 0) return "/";
  return `/${parts.join("/")}/`;
}

function inSection(candidate: URL, page: URL): boolean {
  if (page.pathname === "/" || page.pathname === "") {
    return candidate.pathname === "/" || candidate.pathname === "";
  }
  const path = page.pathname.endsWith("/") ? page.pathname : `${page.pathname}/`;
  return candidate.pathname === page.pathname || candidate.pathname.startsWith(path);
}

function subjectKey(pathname: string): string {
  let path = pathname.toLowerCase();
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the raw path when it is not valid encoding.
  }
  return path
    .replace(/\/+$/, "")
    .replace(/(?:chapter|chap|ch|episode|ep)[-_\s]*\d+/g, "")
    .replace(/[-_]{2,}/g, "-")
    .replace(/\/-+/g, "/")
    .replace(/[-_]+$/g, "")
    .replace(/\/+$/, "");
}

function sameSubject(candidate: URL, page: URL): boolean {
  const left = subjectKey(page.pathname);
  const right = subjectKey(candidate.pathname);
  return left.length >= 8 && left === right;
}

function nearSection(candidate: URL, page: URL): boolean {
  if (page.pathname === "/" || page.pathname === "") {
    return candidate.pathname === "/" || candidate.pathname === "";
  }
  if (inSection(candidate, page)) return true;
  return candidate.pathname.startsWith(parentDir(page.pathname));
}

/** Links this document offers for a same-section walk. Not a site-wide crawl. */
export function listFollowLinks(html: string, pageUrl: string): string[] {
  const root = parse(html);
  const page = new URL(pageUrl);
  const baseHref = root.querySelector("base")?.getAttribute("href");
  const base = baseHref ? new URL(baseHref, page) : page;
  const seen = new Set<string>();
  const nexts: string[] = [];
  const sames: string[] = [];
  const rest: string[] = [];

  const push = (href: string, rank: "next" | "same" | "rest") => {
    const resolved = resolveUrl(href, base);
    if (!resolved) return;
    let candidate: URL;
    try {
      candidate = new URL(resolved);
    } catch {
      return;
    }
    if (candidate.host !== page.host) return;
    if (candidate.pathname === page.pathname && candidate.search === page.search) return;
    if (SKIP_FOLLOW.test(candidate.pathname)) return;
    if (IMAGE_EXT.test(candidate.pathname)) return;
    const same = sameSubject(candidate, page);
    if (rank === "next") {
      if (!nearSection(candidate, page) && !same) return;
    } else if (rank === "same") {
      if (!same) return;
    } else if (!inSection(candidate, page)) {
      return;
    }
    if (seen.has(candidate.href)) return;
    seen.add(candidate.href);
    (rank === "next" ? nexts : rank === "same" ? sames : rest).push(candidate.href);
  };

  for (const el of root.querySelectorAll("a[href], link[href]")) {
    const rel = (el.getAttribute("rel") || "").toLowerCase().split(/\s+/);
    const text = clean(el.text || "", 80);
    const href = el.getAttribute("href") || "";
    let candidate: URL | null = null;
    try {
      const resolved = resolveUrl(href, base);
      candidate = resolved ? new URL(resolved) : null;
    } catch {
      candidate = null;
    }
    const same = candidate !== null && candidate.host === page.host && sameSubject(candidate, page);
    const rank = rel.includes("next") || NEXT_TEXT.test(text) ? "next" : same ? "same" : "rest";
    push(href, rank);
  }

  for (const el of root.querySelectorAll("option[value]")) {
    const href = el.getAttribute("value") || el.getAttribute("data-redirect") || "";
    push(href, "same");
  }

  sames.sort((a, b) => chapterSortKey(a) - chapterSortKey(b));
  return [...nexts, ...sames, ...rest].slice(0, FOLLOW_LIMIT);
}

function chapterSortKey(url: string): number {
  const match = url.match(/(?:chapter|chap|ch|episode|ep)[-_\s]*(\d+)/i);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function canonicalKey(url: string): string {
  try {
    const path = decodeURIComponent(new URL(url).pathname);
    const thumb = path.match(/\/thumb\/(?:[0-9a-f]{1,2}\/){2}(.+?)\/[^/]+$/i);
    if (thumb?.[1]) return thumb[1].toLowerCase();
    return (path.split("/").pop() || path).toLowerCase();
  } catch {
    return url;
  }
}

function preferCandidate(next: Candidate, prev: Candidate): boolean {
  const nextOriginal = !next.url.includes("/thumb/");
  const prevOriginal = !prev.url.includes("/thumb/");
  if (nextOriginal !== prevOriginal) return nextOriginal;
  return next.score > prev.score;
}

function dedupeCandidates(candidates: Iterable<Candidate>): Candidate[] {
  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = canonicalKey(candidate.url);
    const prev = unique.get(key);
    if (!prev) {
      unique.set(key, candidate);
      continue;
    }
    if (preferCandidate(candidate, prev)) {
      unique.set(key, { ...candidate, order: Math.min(candidate.order, prev.order) });
    }
  }
  return [...unique.values()].sort((a, b) => a.order - b.order);
}

function metaValue(root: HTMLElement, name: string): string {
  for (const el of root.querySelectorAll("meta")) {
    const key = (el.getAttribute("property") || el.getAttribute("name") || "").toLowerCase();
    if (key === name) return el.getAttribute("content") || "";
  }
  return "";
}

function collectJsonImages(value: unknown, push: (url: string) => void, depth = 0) {
  if (depth > 8 || value == null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectJsonImages(item, push, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "image" || key === "thumbnailUrl" || key === "contentUrl") {
      takeImage(child, push, 0);
    } else {
      collectJsonImages(child, push, depth + 1);
    }
  }
}

function takeImage(value: unknown, push: (url: string) => void, depth: number) {
  if (depth > 4 || value == null) return;
  if (typeof value === "string") {
    push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) takeImage(item, push, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.url === "string") push(record.url);
    if (typeof record.contentUrl === "string") push(record.contentUrl);
  }
}