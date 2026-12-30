import {
  referenceFor,
  resolveChapterReferences,
  validReference,
  type ChapterReference,
} from "./chapter-reference.ts";
import type { Series } from "./library.ts";
import { parseTags } from "./notebook.ts";

export const SERIES_METADATA_KEY = "vitrine-series-meta-v1";
export const STATUSES = [
  "",
  "Ongoing",
  "Complete",
  "On hiatus",
  "Cancelled",
] as const;
export type StoryArc = {
  id: string;
  name: string;
  chapters: ChapterReference[];
};
export type SeriesMetadata = {
  alternateTitle: string;
  edition?: string;
  editionOf?: string;
  author: string;
  artist: string;
  tags: string[];
  status: (typeof STATUSES)[number];
  notes: string;
  arcs: StoryArc[];
};
export type SeriesRecords = Record<string, SeriesMetadata>;

export function emptyMetadata(): SeriesMetadata {
  return {
    alternateTitle: "",
    author: "",
    artist: "",
    tags: [],
    status: "",
    notes: "",
    arcs: [],
  };
}

const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
const validString = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0;

function validRecord(record: SeriesMetadata): boolean {
  return (
    record &&
    [record.alternateTitle, record.author, record.artist, record.notes].every(
      (v) => typeof v === "string",
    ) &&
    (record.edition === undefined || validString(record.edition)) &&
    (record.editionOf === undefined || validString(record.editionOf)) &&
    STATUSES.includes(record.status) &&
    Array.isArray(record.tags) &&
    record.tags.every(validString) &&
    Array.isArray(record.arcs) &&
    record.arcs.every(
      (arc: StoryArc) =>
        arc &&
        validString(arc.id) &&
        validString(arc.name) &&
        Array.isArray(arc.chapters) &&
        arc.chapters.length > 0 &&
        arc.chapters.every(
          (ch) =>
            ch &&
            validString(ch.label) &&
            validString(ch.key) &&
            validReference(ch),
        ) &&
        new Set(arc.chapters.map((ch) => ch.key)).size === arc.chapters.length,
    ) &&
    new Set(record.arcs.map((a) => a.id)).size === record.arcs.length
  );
}

export function decodeSeriesRecords(raw: string | null): SeriesRecords {
  if (raw === null) return {};
  const records = JSON.parse(raw);
  if (
    !records ||
    typeof records !== "object" ||
    Array.isArray(records) ||
    !Object.values(records as SeriesRecords).every(validRecord)
  )
    throw Error(
      "Cannot read saved series details. Restore a trusted backup before editing.",
    );
  checkEditionLinks(records);
  return records;
}

// Each group points directly to one shelf. Never infer relationships from
// matching series names or release numbers. A removed shelf can return later.
function checkEditionLinks(records: SeriesRecords) {
  for (const [id, record] of Object.entries(records)) {
    const root = record.editionOf;
    if (root && (id === root || records[root]?.editionOf)) {
      throw Error(
        "An edition group must point directly to one primary series.",
      );
    }
  }
}

export function editionIndex(library: Series[], records: SeriesRecords) {
  const primary = library.filter((book) => !records[book.shelfId]?.editionOf);
  const linked = new Set(
    Object.values(records).flatMap((item) => item.editionOf ?? []),
  );
  const families = new Map<string, Series[]>();
  for (const book of library) {
    const root = records[book.shelfId]?.editionOf ?? book.shelfId;
    const siblings = families.get(root) ?? [];
    siblings.push(book);
    families.set(root, siblings);
  }
  return { primary, linked, families };
}

export function cleanMetadata(
  draft: SeriesMetadata,
  tags: string,
): SeriesMetadata {
  const arcs = draft.arcs.map((arc) => ({ ...arc, name: arc.name.trim() }));
  if (arcs.some((arc) => !arc.name || !arc.chapters.length))
    throw Error("Each arc needs a name and at least one chapter.");
  if (new Set(arcs.map((a) => fold(a.name))).size !== arcs.length)
    throw Error("Choose a different name for each story arc.");
  const next = {
    ...draft,
    alternateTitle: draft.alternateTitle.trim(),
    edition: draft.edition?.trim() || undefined,
    editionOf: draft.editionOf || undefined,
    author: draft.author.trim(),
    artist: draft.artist.trim(),
    tags: parseTags(tags),
    notes: draft.notes.trim(),
    arcs,
  };
  if (!validRecord(next))
    throw Error("Check the series details before saving.");
  return next;
}

export function saveSeriesRecord(
  storage: Pick<Storage, "getItem" | "setItem">,
  shelfId: string,
  previous: SeriesMetadata | undefined,
  next: SeriesMetadata,
) {
  const records = decodeSeriesRecords(storage.getItem(SERIES_METADATA_KEY));
  if (JSON.stringify(previous) !== JSON.stringify(records[shelfId]))
    throw Error(
      "This series was edited elsewhere. Copy your changes and reopen the editor.",
    );
  if (!validRecord(next)) throw Error("Could not save these series details.");
  const result = { ...records, [shelfId]: next };
  checkEditionLinks(result);
  storage.setItem(SERIES_METADATA_KEY, JSON.stringify(result));
  return result;
}

export function arcChapters(
  arc: StoryArc,
  series: Series,
  visibleId?: (id: string) => string,
) {
  const resolved = resolveChapterReferences(arc.chapters, series, visibleId);
  const found = new Set(resolved);
  const available = series.chapters.filter((ch) => found.has(ch));
  const missing = arc.chapters.filter((_, index) => !resolved[index]);
  let changes = 0;
  const updated = arc.chapters.map((ref, index) => {
    const match = resolved[index];
    if (
      !match ||
      (ref.anchor && ref.key === match.key && ref.label === match.label)
    )
      return ref;
    changes++;
    return { ...referenceFor(match), anchor: ref.anchor ?? match.pieces[0].id };
  });
  return { available, missing, updated, changes };
}

// Search metadata at series level and arc names at chapter level. Never rebuild
// a chapter from the matching pages alone. Existing page searches may coexist.
export function filterSeries(
  library: Series[],
  records: SeriesRecords,
  query: string,
  matches: ReadonlySet<string>,
  visibleId?: (id: string) => string,
): Series[] {
  const q = fold(query);
  if (!q) return library;
  const scope =
    /^(title|author|artist|tag|status|notes|arc|edition):\s*(.+)$/.exec(q);
  const term = (scope?.[2] ?? q).replace(/^#/, "");
  const field = scope?.[1] ?? (q.startsWith("#") ? "tag" : "");
  return library.flatMap((series) => {
    const info = records[series.shelfId] ?? emptyMetadata();
    const fields: Record<string, string[]> = {
      title: [series.name, info.alternateTitle],
      edition: [info.edition ?? ""],
      author: [info.author],
      artist: [info.artist],
      tag: info.tags,
      status: [info.status],
      notes: [info.notes],
    };
    if (
      term &&
      (field ? (fields[field] ?? []) : Object.values(fields).flat()).some(
        (value) => fold(value).includes(term),
      )
    )
      return [series];
    const arcKeys = new Set<string>();
    if (term && (!field || field === "arc")) {
      for (const arc of info.arcs)
        if (fold(arc.name).includes(term))
          for (const ch of arcChapters(arc, series, visibleId).available)
            arcKeys.add(ch.key);
    }
    const chapters = series.chapters.filter(
      (ch) =>
        arcKeys.has(ch.key) ||
        (!field &&
          (fold(ch.label).includes(q) ||
            ch.pieces.some((p) => matches.has(p.id)))),
    );
    return chapters.length
      ? [
          {
            ...series,
            chapters,
            unread: chapters.reduce((sum, ch) => sum + ch.unread, 0),
          },
        ]
      : [];
  });
}
