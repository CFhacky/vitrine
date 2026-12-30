import type { Piece } from "./cabinet-store.ts";

// Keep citations immutable. Only project their IDs when rendering a visible
// page. Undo stores a former join's ID on its first original in the same
// transaction as the restored bytes, so no localStorage migration is needed.
export function pageTargets(piece: Piece) {
  const targets: { id: string; label: string }[] = [];
  const seen = new Set<string>();
  function visit(row: Piece, label: string, prefix: string) {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    targets.push({ id: row.id, label });
    row.joinedIds?.forEach((id, i) => {
      if (seen.has(id)) return;
      seen.add(id);
      targets.push({ id, label: prefix + "Previous join " + (i + 1) });
    });
    row.relinkedIds?.forEach((id, i) => {
      if (seen.has(id)) return;
      seen.add(id);
      targets.push({ id, label: prefix + "Relinked page " + (i + 1) });
    });
    row.originals?.forEach((child, i) => {
      const name =
        prefix + (i === 0 ? "Top original" : i === 1 ? "Bottom original" : "Original " + (i + 1));
      visit(child, name, name + " / ");
    });
  }
  visit(piece, piece.originals?.length ? "Joined page" : "Page", "");
  return targets;
}

export function pageIndex(pieces: Piece[]) {
  const index = new Map<string, string>();
  for (const piece of pieces) {
    if (!piece.originals?.length && !piece.joinedIds?.length && !piece.relinkedIds?.length)
      continue;
    for (const { id } of pageTargets(piece)) {
      if (id !== piece.id) index.set(id, index.has(id) ? id : piece.id);
    }
  }
  // Never redirect an active ID or guess between conflicting aliases.
  for (const piece of pieces) index.delete(piece.id);
  return (id: string) => index.get(id) ?? id;
}

export function restoreTargets(first: Piece, joined: Piece): Piece {
  return {
    ...first,
    ...(joined.relinkedIds?.length
      ? { relinkedIds: [...new Set([...(first.relinkedIds ?? []), ...joined.relinkedIds])] }
      : {}),
    joinedIds: [...new Set([...(first.joinedIds ?? []), joined.id, ...(joined.joinedIds ?? [])])],
  };
}

// Manual links belong to the displayed page. A split carries them to its
// first original, independently of the permanent aliases for previous joins.
export function editPageLink<T extends Piece>(page: T, id: string, unlink: boolean): T {
  const existing = page.relinkedIds ?? [];
  if (unlink) {
    if (!existing.includes(id)) throw Error("This link changed. Reload the cabinet.");
    const next = { ...page };
    next.relinkedIds = existing.filter((key) => key !== id);
    if (!next.relinkedIds.length) delete next.relinkedIds;
    return next;
  }
  if (!id.trim() || pageTargets(page).some((target) => target.id === id)) {
    throw Error("The page ID is invalid or already linked. Reload the cabinet.");
  }
  return { ...page, relinkedIds: [...existing, id] };
}
