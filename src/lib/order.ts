export type OrderedPiece = {
  id: string;
  shelfId: string;
  sourcePage: string;
  order: number;
  savedAt: number;
};

/**
 * Put each source (a chapter, a page) in the order it was first saved,
 * and keep the scan order inside that source. Later saves append.
 * Duplicate `order` values across sources were what interleaved chapters.
 */
export function sequencePieces<T extends OrderedPiece>(pieces: readonly T[]): { pieces: T[]; changed: boolean } {
  const groups = new Map<string, T[]>();
  for (const piece of pieces) {
    const key = `${piece.shelfId}\n${piece.sourcePage || piece.id}`;
    const group = groups.get(key);
    if (group) group.push(piece);
    else groups.set(key, [piece]);
  }
  const byShelf = new Map<string, T[][]>();
  for (const group of groups.values()) {
    const shelfId = group[0]?.shelfId ?? "";
    const list = byShelf.get(shelfId);
    if (list) list.push(group);
    else byShelf.set(shelfId, [group]);
  }
  const assigned = new Map<string, number>();
  for (const shelfGroups of byShelf.values()) {
    shelfGroups.sort((a, b) => startOf(a) - startOf(b) || (a[0]?.order ?? 0) - (b[0]?.order ?? 0));
    let order = 0;
    for (const group of shelfGroups) {
      const sorted = [...group].sort((a, b) => a.order - b.order || a.savedAt - b.savedAt);
      for (const piece of sorted) {
        assigned.set(piece.id, order);
        order += 1;
      }
    }
  }
  let changed = false;
  const next = pieces.map((piece) => {
    const order = assigned.get(piece.id) ?? piece.order;
    if (order === piece.order) return piece;
    changed = true;
    return { ...piece, order };
  });
  return { pieces: next, changed };
}

function startOf(group: readonly OrderedPiece[]): number {
  let start = Number.POSITIVE_INFINITY;
  for (const piece of group) if (piece.savedAt < start) start = piece.savedAt;
  return start;
}
