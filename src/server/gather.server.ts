import type { GatherResult } from "../lib/gather-types.ts";
import { siteHost } from "../lib/gather-types.ts";
import { extractPage } from "./extract.server.ts";
import { fetchPublic, statusMessage } from "./guard.server.ts";

const PAGE_ACCEPT =
  "text/html,application/xhtml+xml,image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.8,*/*;q=0.1";

const IMAGE_ACCEPT = "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5";

const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp"]);

export async function gatherPublic(raw: string): Promise<GatherResult> {
  const fetched = await fetchPublic(raw, {
    accept: PAGE_ACCEPT,
    maxBytes: 1_500_000,
    prefer: "page",
  });
  if (fetched.status >= 400) throw new Error(statusMessage(fetched.status));
  if (fetched.contentType.toLowerCase().includes("svg")) {
    throw new Error("SVG files are skipped.");
  }
  if (fetched.imageHeader) {
    const host = siteHost(fetched.finalUrl);
    return {
      pageUrl: fetched.finalUrl,
      title: titleFromUrl(fetched.finalUrl),
      siteName: host,
      host,
      credit: "",
      images: [{ url: fetched.finalUrl, alt: "", kind: "link" }],
      follow: [],
    };
  }
  if (!fetched.body) throw new Error("That page had nothing to read.");
  const type = fetched.contentType.toLowerCase();
  if (type && !type.includes("html") && !type.includes("xml") && !type.startsWith("text/")) {
    throw new Error("That address is not a page or a picture.");
  }
  const result = extractPage(fetched.body.toString("utf8"), fetched.finalUrl);
  if (result.images.length === 0 && result.follow.length === 0) {
    throw new Error("No pictures found. Try a gallery page, or paste a direct image address.");
  }
  return result;
}

export async function downloadPublicImage(
  raw: string,
  referer?: string,
  signal?: AbortSignal,
): Promise<{ mime: string; body: Buffer; finalUrl: string }> {
  const fetched = await fetchPublic(raw, {
    accept: IMAGE_ACCEPT,
    maxBytes: 12 * 1024 * 1024,
    prefer: "image",
    referer,
    signal,
  });
  if (fetched.status >= 400) throw new Error(statusMessage(fetched.status));
  if (!fetched.body || fetched.body.length === 0) throw new Error("That picture was empty.");
  const mime = sniffMime(fetched.body);
  if (!mime || !IMAGE_MIME.has(mime)) {
    throw new Error("That address did not return a picture.");
  }
  return { mime, body: fetched.body, finalUrl: fetched.finalUrl };
}

export function sniffMime(buf: Uint8Array): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = String.fromCharCode(buf[8] ?? 0, buf[9] ?? 0, buf[10] ?? 0, buf[11] ?? 0);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return null;
}

function titleFromUrl(value: string): string {
  try {
    const path = decodeURIComponent(new URL(value).pathname);
    const file = path.split("/").filter(Boolean).pop() || "Picture";
    return file
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
  } catch {
    return "Picture";
  }
}
