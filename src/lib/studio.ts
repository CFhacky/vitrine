import { isPrintPreset, type PrintPreset } from "./print-layout.ts";
import type { Chapter, Series } from "./library.ts";

export const STUDIO_KEY = "vitrine-studio-v1";
export type Volume = {
  id: string;
  title: string;
  shelfId: string;
  print?: PrintPreset;
  items: { key: string; label: string; pageOrder?: string[] }[];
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
      (p.print !== undefined && !isPrintPreset(p.print)) ||
      p.items.some((item: Volume["items"][number]) =>
        !item || typeof item.key !== "string" || typeof item.label !== "string" ||
        (item.pageOrder !== undefined && !validOrder(item.pageOrder))) ||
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

function validOrder(order: unknown): order is string[] {
  return Array.isArray(order) && order.length > 0 &&
    order.every(id => typeof id === "string" && id.trim()) &&
    new Set(order).size === order.length;
}

export function movePage(ids: string[], from: number, to: number) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || !ids[from] || !ids[to] || from === to)
    return ids;
  const next = [...ids];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

// A custom order must remain a permutation of the exact chapter inventory.
// A stitch, deletion or new import requires explicit review, even at equal length.
export function orderPages(chapter: Chapter, ids?: string[]): Chapter | null {
  if (!ids) return chapter;
  if (ids.length !== chapter.pieces.length || !validOrder(ids)) return null;
  const pieces = new Map(chapter.pieces.map(piece => [piece.id, piece]));
  if (pieces.size !== ids.length || ids.some(id => !pieces.has(id))) return null;
  return { ...chapter, pieces: ids.map(id => pieces.get(id)!) };
}

export function setPageOrder(volume: Volume, chapter: Chapter, order: string[]): Volume {
  if (chapter.shelfId !== volume.shelfId || !orderPages(chapter, order))
    throw new Error("The pages changed. Reopen the contact sheet.");
  const original = chapter.pieces.every((page, index) => page.id === order[index]);
  return {
    ...volume,
    items: volume.items.map(item => {
      if (item.key !== chapter.key) return item;
      const updated = { ...item };
      if (original) delete updated.pageOrder;
      else updated.pageOrder = [...order];
      return updated;
    }),
  };
}

export function resolveVolume(volume: Volume, series?: Series) {
  const lookup = new Map(series?.chapters.map(c => [c.key,c]));
  let pages = 0;
  let conflicts = 0;
  const ordered: Chapter[] = [];
  const rows = volume.items.map(item => {
    const source = lookup.get(item.key);
    if (!source?.pieces.length || source.shelfId !== volume.shelfId)
      return { item, source: null, chapter: null, page: null };
    const page = pages + 1;
    pages += source.pieces.length;
    const chapter = orderPages(source, item.pageOrder);
    if (chapter) ordered.push(chapter);
    else conflicts++;
    return { item, source, chapter, page };
  });
  const missing = rows.length - ordered.length - conflicts;
  return { rows, pages, missing, conflicts, chapters: missing || conflicts ? [] : ordered };
}
