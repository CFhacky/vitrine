import type { Chapter, Series } from "./library.ts";

// Version one stored only the printed label and a parser-derived key.
export type ChapterReference = Pick<Chapter, "key" | "label"> & {
  referenceVersion?: 2;
  anchor?: string;
};

export function validReference(ref: ChapterReference): boolean {
  return (
    (ref.referenceVersion === undefined && ref.anchor === undefined) ||
    (ref.referenceVersion === 2 &&
      typeof ref.anchor === "string" &&
      !!ref.anchor.trim())
  );
}

export function referenceFor(chapter: Chapter): ChapterReference {
  return {
    key: chapter.key,
    label: chapter.label,
    referenceVersion: 2,
    anchor: chapter.pieces[0].id,
  };
}

// Resolve inside one series only. An upgraded reference follows its saved
// image, never a reused chapter key. Repeated IDs or converging references
// need review. Unavailable entries retain their original identity.
export function resolveChapterReferences(
  refs: ChapterReference[],
  series: Series,
  visibleId: (id: string) => string = (id) => id,
) {
  const keys = new Map<string, Chapter | null>();
  const pages = new Map<string, Chapter | null>();
  const wanted = new Set(
    refs.flatMap((ref) => (ref.anchor ? [visibleId(ref.anchor)] : [])),
  );
  const previous = new Set(refs.map((ref) => ref.key));
  for (const ch of series.chapters) {
    if (ch.shelfId !== series.shelfId || !ch.pieces.length) continue;
    keys.set(ch.key, keys.has(ch.key) ? null : ch);
    if (!wanted.size) continue;
    for (const piece of ch.pieces) {
      if (wanted.has(piece.id))
        pages.set(piece.id, pages.has(piece.id) ? null : ch);
    }
  }
  const counts = new Map<string, number>();
  const matches = refs.map((ref) => {
    if (!validReference(ref)) return null;
    const match = ref.anchor
      ? pages.get(visibleId(ref.anchor))
      : keys.get(ref.key);
    if (
      !match ||
      keys.get(match.key) !== match ||
      (!ref.anchor && match.label !== ref.label)
    ) {
      return null;
    }
    counts.set(match.key, (counts.get(match.key) ?? 0) + 1);
    return match;
  });
  return matches.map((match, index) => {
    if (!match || counts.get(match.key) !== 1) return null;
    if (match.key !== refs[index].key && previous.has(match.key)) return null;
    return match;
  });
}
