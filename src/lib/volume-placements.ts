import type { Chapter, LibraryPiece } from "./library.ts";

// References to an image from another chapter in this series. A null target
// adds a page. Keeping a replaced ID allows the original to be restored.
export type Placement = [image: string, replaces: string | null];

export function validPlacements(order: string[] | undefined, placements: Placement[]) {
  if (!order || !Array.isArray(placements) || !placements.length) return false;
  const used = new Set(order);
  const available = new Set(order);
  for (const pair of placements) {
    if (!Array.isArray(pair) || pair.length !== 2 || !available.delete(pair[0])) return false;
    const target = pair[1];
    if (target === null) continue;
    if (typeof target !== "string" || !target.trim() || used.has(target)) return false;
    used.add(target);
  }
  return used.size > placements.length;
}

export function placementLibrary(chapters: Chapter[], shelfId: string, wanted?: Set<string>) {
  const pages = new Map<string, LibraryPiece | null>();
  for (const chapter of chapters) {
    if (chapter.shelfId !== shelfId) continue;
    for (const piece of chapter.pieces) {
      if (!wanted || wanted.has(piece.id)) pages.set(piece.id, pages.has(piece.id) ? null : piece);
    }
  }
  return pages;
}

export function placePages(
  source: Chapter,
  placements: Placement[] | undefined,
  library?: ReturnType<typeof placementLibrary>,
) {
  if (!placements?.length) return source;
  const originals = new Map(source.pieces.map((piece) => [piece.id, piece]));
  const pieces = new Map(originals);
  for (const [id, replaces] of placements) {
    const page = library?.get(id);
    if (!page || originals.has(id) || pieces.has(id)) return null;
    if (replaces !== null && (!originals.has(replaces) || !pieces.delete(replaces))) return null;
    pieces.set(id, page);
  }
  return { ...source, pieces: [...pieces.values()] };
}
