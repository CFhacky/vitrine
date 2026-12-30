export const NOTEBOOK_KEY = "vitrine-notebook-v1";

export type Citation = {
  id: string;
  series: string;
  chapter: string;
  page: number;
};
export type ReadingNote = Citation & {
  text: string;
  tags: string[];
  changed: string;
};

export function parseTags(value: string) {
  const unique = new Map<string, string>();
  for (const tag of value.split(",")) {
    const trimmed = tag.trim().replace(/^#+/, "").trim();
    if (trimmed && !unique.has(trimmed.toLowerCase()))
      unique.set(trimmed.toLowerCase(), trimmed);
  }
  return [...unique.values()];
}

export function readNotes(storage: Pick<Storage, "getItem">): ReadingNote[] {
  const json = storage.getItem(NOTEBOOK_KEY);
  if (json === null) return [];
  const rows = JSON.parse(json);
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (row) =>
        row &&
        ["id", "series", "chapter", "text", "changed"].every(
          (key) => typeof row[key] === "string",
        ) &&
        Array.isArray(row.tags) &&
        row.tags.every((value: unknown) => typeof value === "string") &&
        Number.isSafeInteger(row.page) &&
        row.page > 0,
    )
  ) {
    throw new Error("Unreadable notebook. Restore a known good backup.");
  }
  return rows;
}

export function saveNote(
  storage: Pick<Storage, "getItem" | "setItem">,
  pageId: string,
  note: ReadingNote | null,
) {
  const next = readNotes(storage).filter((row) => row.id !== pageId);
  if (note) next.unshift(note);
  storage.setItem(NOTEBOOK_KEY, JSON.stringify(next));
  return next;
}

function inline(value: string) {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\*_[\]<>#|!`]/g, "\\$&");
}

export function notebookMarkdown(notes: ReadingNote[]) {
  const lines = ["# Vitrine reading notebook", ""];
  for (const note of notes) {
    lines.push(
      "## " +
        inline(note.series) +
        " / " +
        inline(note.chapter) +
        " / p. " +
        note.page,
      "",
      "Vitrine page ID " + inline(note.id),
      "",
    );
    if (note.tags.length)
      lines.push("Tags " + note.tags.map(inline).join(", "), "");
    if (note.text)
      lines.push(
        ...note.text.split(/\r?\n/).map((line) => "> " + inline(line)),
        "",
      );
  }
  return lines.join("\n");
}
