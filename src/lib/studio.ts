import type { Chapter, Series } from "./library.ts";

export const STUDIO_KEY = "vitrine-studio-v1";
export type Volume = {
  id: string;
  title: string;
  shelfId: string;
  items: { key: string; label: string }[];
};

// Save placement references, never image data. Repaired pages flow into subsequent exports.
export function newVolume(series?: Series): Volume {
  return { id: "", title: series ? series.name + " · Volume 1" : "", shelfId: series?.shelfId ?? "", items: [] };
}

export function readVolumes(raw: string | null): Volume[] {
  if (raw === null) return [];
  const projects = JSON.parse(raw);
  if (
    !Array.isArray(projects) ||
    projects.some(p =>
      !p || typeof p.id !== "string" || !p.id || typeof p.title !== "string" ||
      typeof p.shelfId !== "string" || !Array.isArray(p.items) ||
      p.items.some((item: Volume["items"][number]) =>
        !item || typeof item.key !== "string" || typeof item.label !== "string") ||
      new Set(p.items.map((i: Volume["items"][number]) => i.key)).size !== p.items.length
    ) ||
    new Set(projects.map(p => p.id)).size !== projects.length
  ) throw Error("Invalid Studio projects.");
  return projects;
}

export function addChapters(volume: Volume, chapters: Chapter[]): Volume {
  const used = new Set(volume.items.map(i => i.key));
  const items = [...volume.items];
  for (const ch of chapters) {
    if (volume.shelfId !== ch.shelfId || used.has(ch.key)) continue;
    items.push({ key: ch.key, label: ch.label });
    used.add(ch.key);
  }
  return { ...volume, items };
}

export function moveChapter(volume: Volume, index: number, offset: number): Volume {
  const items = [...volume.items];
  const to = index + offset;
  if (!items[index] || !items[to]) return volume;
  items.splice(to, 0, ...items.splice(index, 1));
  return { ...volume, items };
}

export function resolveVolume(volume: Volume, series?: Series) {
  const lookup = new Map(series?.chapters.map(c => [c.key,c]));
  let pages = 0;
  const ordered: Chapter[] = [];
  const rows = volume.items.map(item => {
    const chapter = lookup.get(item.key);
    if (!chapter?.pieces.length || chapter.shelfId !== volume.shelfId) return { item, chapter: null, page: null };
    const page = pages + 1;
    pages += chapter.pieces.length;
    ordered.push(chapter);
    return { item, chapter, page };
  });
  const missing = rows.length - ordered.length;
  return { rows, pages, missing, chapters: missing ? [] : ordered };
}
