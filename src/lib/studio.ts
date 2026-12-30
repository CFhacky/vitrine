import { placePages, placementLibrary, validPlacements, type Placement } from "./volume-placements.ts";
import { validSpreads, type Spread } from "./volume-spreads.ts";
import { validMatter, type Matter } from "./volume-matter.ts";
import { isPrintPreset, type PrintPreset } from "./print-layout.ts";
import { outputSize, validCrop, type Crop, type Rotation } from "./page-rotation.ts";
import type { Chapter, Series } from "./library.ts";
import { referenceFor, resolveChapterReferences, validReference, type ChapterReference } from "./chapter-reference.ts";

export const STUDIO_KEY = "vitrine-studio-v1";
export type StudioChapter = Chapter & { placements?: Placement[]; spreads?: Spread[]; rotations?: Map<string, Rotation>; crops?: Map<string, Crop> };
export type Volume = {
  id: string;
  title: string;
  shelfId: string;
  print?: PrintPreset;
  items: (ChapterReference & { placements?: Placement[]; spreads?: Spread[]; pageOrder?: string[]; rotations?: [string, Rotation][]; crops?: [string, Crop][] })[];
  matter?: Matter;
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
      (p.matter !== undefined && !validMatter(p.matter)) ||
      p.items.some((item: Volume["items"][number]) =>
        !item || typeof item.key !== "string" || typeof item.label !== "string" || !validReference(item) ||
        (item.pageOrder !== undefined && !validOrder(item.pageOrder)) ||
        (item.rotations !== undefined && !validRotations(item.pageOrder, item.rotations)) ||
        (item.crops !== undefined && !validCrops(item.pageOrder, item.crops)) ||
        (item.placements !== undefined && !validPlacements(item.pageOrder, item.placements)) ||
        (item.spreads !== undefined && !validSpreads(item.pageOrder, item.spreads))) ||
      new Set(p.items.map((i: Volume["items"][number]) => i.key)).size !== p.items.length
    ) ||
    new Set(projects.map(p => p.id)).size !== projects.length
  ) throw Error("Invalid Studio projects.");
  return projects;
}

export function borrowedPages(volume: Volume, exceptKey?: string) {
  return new Set(volume.items.flatMap(item =>
    item.key !== exceptKey && item.placements ? item.placements.map(([id]) => id) : []
  ));
}

export function addChapters(volume: Volume, chapters: Chapter[]): Volume {
  const used = new Set(volume.items.map(i => i.key));
  const reserved = borrowedPages(volume);
  const items = [...volume.items];
  for (const ch of chapters) {
    if (volume.shelfId !== ch.shelfId || !ch.pieces.length || used.has(ch.key)) continue;
    if (reserved.size && ch.pieces.some(piece => reserved.has(piece.id))) continue;
    items.push(referenceFor(ch));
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

function validRotations(ids: string[] | undefined, rotations: [string, Rotation][]) {
  if (!ids || !Array.isArray(rotations) || !rotations.length) return false;
  const available = new Set(ids);
  return rotations.every(pair => Array.isArray(pair) && pair.length === 2 &&
    [90,180,270].includes(pair[1]) && available.delete(pair[0]));
}

function validCrops(ids: string[] | undefined, crops: [string, Crop][]) {
  if (!ids || !Array.isArray(crops) || !crops.length) return false;
  const available = new Set(ids);
  return crops.every(pair => Array.isArray(pair) && pair.length === 2 &&
    validCrop(pair[1]) && available.delete(pair[0]));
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
export function orderPages(chapter: Chapter, ids?: string[], turns?: [string, Rotation][], trims?: [string, Crop][], spreads?: Spread[]): StudioChapter | null {
  if (spreads && !validSpreads(ids, spreads)) return null;
  if (turns && !validRotations(ids, turns)) return null;
  if (trims && !validCrops(ids, trims)) return null;
  if (!ids) return chapter;
  if (ids.length !== chapter.pieces.length || !validOrder(ids)) return null;
  const pieces = new Map(chapter.pieces.map(piece => [piece.id, piece]));
  if (pieces.size !== ids.length || ids.some(id => !pieces.has(id))) return null;
  const rotations = turns && new Map(turns);
  const crops = trims && new Map(trims);
  const ordered = [];
  for (const id of ids) {
    const piece = pieces.get(id)!;
    const angle = rotations?.get(id);
    const crop = crops?.get(id);
    const size = outputSize(piece, angle, crop);
    if (!size) return null;
    ordered.push(angle || crop ? { ...piece, ...size } : piece);
  }
  return { ...chapter, pieces: ordered, rotations, crops, spreads };
}

export function setPageOrder(volume: Volume, chapter: Chapter, order: string[], rotations?: Map<string, Rotation>, crops?: Map<string, Crop>, pairs?: Spread[],
  additions?: Placement[], library?: ReturnType<typeof placementLibrary>): Volume {
  const placements = additions?.length ? additions : undefined;
  const effective = placePages(chapter, placements, library);
  if (!effective || (placements && !validPlacements(order,placements)))
    throw Error("These pages changed. Choose a current page from the library.");
  const spreads = pairs?.length ? pairs : undefined;
  const turns = rotations?.size ? [...rotations] : undefined;
  const trims = crops?.size ? [...crops] : undefined;
  if (chapter.shelfId !== volume.shelfId || !orderPages(effective, order, turns, trims, spreads))
    throw new Error("The pages changed. Reopen the contact sheet.");
  const original = chapter.pieces.every((page, index) => page.id === order[index]);
  return {
    ...volume,
    items: volume.items.map(item => {
      if (item.key !== chapter.key) return item;
      const updated = { ...item };
      if (turns) updated.rotations = turns;
      else delete updated.rotations;
      if (trims) updated.crops = trims;
      else delete updated.crops;
      if (spreads) updated.spreads = spreads;
      else delete updated.spreads;
      if (placements) updated.placements = placements;
      else delete updated.placements;
      if (original && !turns && !trims && !spreads && !placements) delete updated.pageOrder;
      else updated.pageOrder = [...order];
      return updated;
    }),
  };
}

export function relinkVolumeChapter(volume: Volume, index: number, chapter: Chapter): Volume {
  const old = volume.items[index];
  if (!old || chapter.shelfId !== volume.shelfId || !chapter.pieces.length ||
      volume.items.some((item, i) => i !== index && item.key === chapter.key)) {
    throw Error("Choose an unused chapter from this series.");
  }
  const items = [...volume.items];
  // Keep every custom edit. Existing order checks block publication when
  // the selected chapter does not contain exactly the edited inventory.
  items[index] = { ...old, ...referenceFor(chapter) };
  return { ...volume, items };
}

export function resolveVolume(volume: Volume, series?: Series, visibleId?: (id: string) => string) {
  const resolved = series ? resolveChapterReferences(volume.items, series, visibleId) : [];
  let changes = 0;
  let pages = 0;
  let conflicts = 0;
  const ordered: StudioChapter[] = [];
  const borrowed = borrowedPages(volume);
  const included = new Set(resolved);
  const available = borrowed.size && series
    ? placementLibrary(series.chapters.filter(ch => !included.has(ch)),volume.shelfId,borrowed)
    : undefined;
  const used = new Set<string>();
  const rows = volume.items.map((saved,index) => {
    const source = resolved[index];
    if (!source?.pieces.length || source.shelfId !== volume.shelfId)
      return { item: saved, source: null, chapter: null, page: null };
    let item = saved;
    if (!saved.anchor || source.key !== saved.key || source.label !== saved.label) {
      item = { ...saved, ...referenceFor(source), anchor: saved.anchor ?? source.pieces[0].id };
      changes++;
    }
    const page = pages + 1;
    const duplicate = item.placements?.some(([id]) => used.has(id));
    const effective = duplicate ? null : placePages(source, item.placements, available);
    const chapter = effective && orderPages(effective, item.pageOrder, item.rotations, item.crops, item.spreads);
    if (chapter && item.placements) {
      chapter.placements = item.placements;
      for (const [id] of item.placements) used.add(id);
    }
    pages += (chapter ?? source).pieces.length - (chapter?.spreads?.length ?? 0);
    if (chapter) ordered.push(chapter);
    else conflicts++;
    return { item, source, chapter, page };
  });
  const missing = rows.length - ordered.length - conflicts;
  const updated = changes ? { ...volume, items: rows.map(row => row.item) } : volume;
  return { rows, pages, missing, conflicts, changes, updated, chapters: missing || conflicts ? [] : ordered };
}
