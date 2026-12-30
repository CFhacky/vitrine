import type { ReadingNote } from "./notebook.ts";

type SeriesOrder = { chapters: { label: string; pieces: { id: string }[] }[] };
type Position = { chapter: string; page: number };
type Reference = Position & { id: string; target: string; text: string };
type Subject = { tag: string; references: Reference[] };

// Stop at the current page even on a reread. A later chapter marked read
// previously must not introduce subjects, counts or previews here.
export function readThrough(
  series: SeriesOrder | undefined,
  current: string,
  seen: ReadonlySet<string>,
) {
  const allowed = new Map<string, Position>();
  for (const chapter of series?.chapters ?? []) {
    for (const [i, piece] of chapter.pieces.entries()) {
      if (piece.id === current || seen.has(piece.id))
        allowed.set(piece.id, { chapter: chapter.label, page: i + 1 });
      if (piece.id === current) return allowed;
    }
  }
  return new Map<string, Position>();
}

export function notebookSubjects(
  notes: ReadingNote[],
  visibleId: (id: string) => string,
  allowed: ReadonlyMap<string, Position>,
) {
  const byPage = new Map<string, ReadingNote[]>();
  for (const note of notes) {
    const target = visibleId(note.id);
    if (!allowed.has(target)) continue;
    const rows = byPage.get(target) ?? [];
    rows.push(note);
    byPage.set(target, rows);
  }
  const subjects = new Map<string, Subject>();
  for (const [target, position] of allowed) {
    for (const note of byPage.get(target) ?? []) {
      const added = new Set<string>();
      for (const raw of note.tags) {
        const tag = raw.trim();
        const key = tag.normalize("NFKC").toLowerCase();
        if (!key || added.has(key)) continue;
        added.add(key);
        const subject = subjects.get(key) ?? { tag, references: [] };
        subject.references.push({ ...position, target, id: note.id, text: note.text });
        subjects.set(key, subject);
      }
    }
  }
  return [...subjects.values()].sort((a, b) => a.tag.localeCompare(b.tag));
}
