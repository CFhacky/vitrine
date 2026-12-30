import type { ReadingNote } from "./notebook.ts";

type SeriesOrder = { chapters: { label: string; pieces: { id: string }[] }[] };
type Position = { chapter: string; page: number };
type OrderedPosition = Position & { order: number };
type Reference = Position & { id: string; target: string; text: string };
type Subject = { tag: string; references: Reference[] };

// Stop at the current page even on a reread. A later chapter marked read
// previously must not introduce subjects, counts or previews here.
export function readThrough(
  series: SeriesOrder | undefined,
  current: string,
  seen: ReadonlySet<string>,
) {
  const allowed = new Map<string, OrderedPosition>();
  for (const chapter of series?.chapters ?? []) {
    for (const [i, piece] of chapter.pieces.entries()) {
      if (piece.id === current || seen.has(piece.id))
        allowed.set(piece.id, { chapter: chapter.label, page: i + 1, order: allowed.size });
      if (piece.id === current) return allowed;
    }
  }
  return new Map<string, OrderedPosition>();
}

export function notebookSubjects(
  notes: ReadingNote[],
  visibleId: (id: string) => string,
  allowed: ReadonlyMap<string, OrderedPosition>,
) {
  // Most visited pages have no notes. Use the read-through sequence rather
  // than walking every page again or guessing order from edition labels.
  const rows: { note: ReadingNote; target: string; position: OrderedPosition }[] = [];
  for (const note of notes) {
    if (!note.tags.length) continue;
    const target = visibleId(note.id);
    const position = allowed.get(target);
    if (position) rows.push({ note, target, position });
  }
  // Stable sort preserves notebook order for notes on a stitched page.
  rows.sort((a, b) => a.position.order - b.position.order);
  const subjects = new Map<string, Subject>();
  for (const {
    note,
    target,
    position: { chapter, page },
  } of rows) {
    const added = new Set<string>();
    for (const raw of note.tags) {
      const tag = raw.trim();
      const key = tag.normalize("NFKC").toLowerCase();
      if (!key || added.has(key)) continue;
      added.add(key);
      const subject = subjects.get(key) ?? { tag, references: [] };
      subject.references.push({ chapter, page, target, id: note.id, text: note.text });
      subjects.set(key, subject);
    }
  }
  return [...subjects.values()].sort((a, b) => a.tag.localeCompare(b.tag));
}
