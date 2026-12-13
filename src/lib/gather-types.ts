export type GatheredImage = {
  url: string;
  alt: string;
  kind: "share" | "page" | "link";
  /** Page this picture was found on. Chapters stay separable after a multi-page gather. */
  foundOn?: string;
};

export type GatherResult = {
  pageUrl: string;
  title: string;
  siteName: string;
  host: string;
  credit: string;
  images: GatheredImage[];
  /** Same-section pages the document itself links, in walk order. */
  follow: string[];
};

export function siteHost(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
