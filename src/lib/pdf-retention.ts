import type { Piece } from "./cabinet-store.ts";
type Source = NonNullable<Piece["pdfSource"]>;

export function walkPages(page: Piece, visit: (part: Piece) => void) {
  visit(page);
  for (const child of page.originals ?? []) walkPages(child, visit);
}

export function attachments(page: Piece) {
  const ids: string[] = [];
  walkPages(page, (part) => {
    if (part.pdfSource) ids.push(part.id, part.pdfSource.digest);
  });
  return JSON.stringify(ids);
}

// During Undo don't write another copy of a source inherited by a survivor.
export function withoutExistingSources<T extends Piece>(page: T, existing: Set<string>): T {
  if (!existing.size) return page;
  const copy = { ...page };
  if (copy.pdfSource && existing.has(copy.pdfSource.digest)) delete copy.pdfSource;
  if (copy.originals)
    copy.originals = copy.originals.map((child) => withoutExistingSources(child, existing));
  return copy;
}

// The deletion and attachment transfer must commit together. Read actual rows
// here because another tab may already have moved the PDF. Nested originals
// must keep their own source so splitting a spread preserves it.
export function deleteAndRetain(store: IDBObjectStore, ids: Set<string>) {
  type Row = Piece & { blob: Blob };
  const updated = new Map<string, Row>();
  const pending = new Map<string, Source>();
  let remaining = ids.size;
  for (const id of ids) {
    const read = store.get(id);
    read.onsuccess = () => {
      if (read.result)
        walkPages(read.result, (part) => {
          if (part.pdfSource) pending.set(part.sourcePage, part.pdfSource);
        });
      if (--remaining || !pending.size) return;
      const scan = store.openCursor();
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) return;
        const row: Row = cursor.value;
        let changed = false;
        walkPages(row, (part) => {
          const source = pending.get(part.sourcePage);
          if (!source || part.originals?.length) return;
          if (!part.pdfSource) {
            part.pdfSource = source;
            changed = true;
          }
          if (part.pdfSource.digest === source.digest) pending.delete(part.sourcePage);
        });
        if (changed) {
          cursor.update(row);
          updated.set(row.id, row);
        }
        if (pending.size) cursor.continue();
      };
    };
    store.delete(id);
  }
  return updated;
}
