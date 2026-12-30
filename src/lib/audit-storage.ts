import { validPageText } from "./page-text.ts";
import type { Piece, Shelf } from "./cabinet-store.ts";
import type { AuditFinding } from "./cabinet-audit.ts";

export type StoredPage = Piece & { blob: Blob };
type RecordLike = Record<string, unknown>;
function object(value: unknown): value is RecordLike {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function numeric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value);
}
function size(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function invalidImage(row: RecordLike): string | undefined {
  if (!size(row.width) || !size(row.height)) return "dimensions";
  if (!size(row.bytes)) return "byte count";
  if (!text(row.mime)) return "mime";
  if (row.sourceDigest !== undefined && typeof row.sourceDigest !== "string") return "checksum";
}

function invalidPage(value: unknown, seen = new Set<object>(), depth = 0): string | undefined {
  if (!object(value) || !text(value.id)) return "page ID";
  if (seen.has(value) || depth > 64) return "original image references";
  seen.add(value);
  if (!text(value.shelfId)) return "shelf ID";
  if (!text(value.title)) return "title";
  for (const key of ["imageUrl", "sourcePage", "host", "artist", "notes"]) {
    if (typeof value[key] !== "string") return key;
  }
  if (!numeric(value.savedAt)) return "save time";
  // Legacy records can omit tags and order. Normalize them only in memory.
  if (value.order !== undefined && !numeric(value.order)) return "order";
  if (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.some(t => typeof t !== "string"))) return "tags";
  if (!(value.blob instanceof Blob)) return "image blob";
  if (value.pageText !== undefined && !validPageText(value.pageText)) return "page text";
  const pdf = value.pdfSource;
  if (pdf !== undefined && (!object(pdf) || !(pdf.blob instanceof Blob) || !pdf.blob.size ||
      !text(pdf.name) || !text(pdf.digest) || !/^[a-f0-9]{64}$/.test(pdf.digest))) return "PDF source";
  if (value.joinedIds !== undefined && (!Array.isArray(value.joinedIds) || value.joinedIds.some(id => !text(id)))) return "joined page IDs";
  if (value.relinkedIds !== undefined && (!Array.isArray(value.relinkedIds) || value.relinkedIds.some(id => !text(id)))) return "relinked page IDs";
  if (value.originals !== undefined && (!Array.isArray(value.originals) ||
    value.originals.some(original => invalidPage(original,seen,depth+1)))) return "stitched originals";
  const previous = value.imageHistory;
  if (previous !== undefined && (!Array.isArray(previous) || previous.some(v =>
    !object(v) || invalidImage(v) || !text(v.revision) ||
    (v.pageText !== undefined && (!validPageText(v.pageText) || v.pageText.digest !== v.sourceDigest)) ||
    !(v.blob instanceof Blob || (v.blob === undefined && typeof v.emptyType === "string"))
  ))) return "replacement history";
  if (value.imageRevision !== undefined && !text(value.imageRevision)) return "image revision";
  if ((Array.isArray(previous) ? previous.at(-1)?.revision : undefined) !== value.imageRevision) return "image revision";
  return invalidImage(value);
}

/** Inspect exactly what was stored, before the UI applies fallbacks. Never modify
 * a record in response to a read. Keep invalid rows out of the React view. */
export function inspectRawRecords(shelfRows: unknown[], pageRows: unknown[]) {
  const issues: AuditFinding[] = [];
  const shelves: Shelf[] = [];
  const pages: StoredPage[] = [];
  for (const [index, row] of shelfRows.entries()) {
    if (!object(row) || !text(row.id) || !text(row.name) || !numeric(row.createdAt)) {
      issues.push({ severity:"error", detail:"Malformed shelf record #" + (index+1) + ". Stored data retained." });
    } else {
      const shelf = { ...row };
      delete shelf._restoreId;
      shelves.push(shelf as Shelf);
    }
  }
  for (const [index,row] of pageRows.entries()) {
    const field = invalidPage(row);
    if (field) {
      const id = object(row) && text(row.id) ? row.id.slice(0,80) : "#" + (index+1);
      issues.push({ severity:"error", detail:"Malformed page record " + id + " (" + field + "). Stored data retained." });
    } else {
      const page = row as StoredPage;
      pages.push(page);
      if (page.bytes !== page.blob.size) {
        issues.push({ severity:"warning", detail:"Byte count differs from stored image: " + page.title });
      }
    }
  }
  return {shelves,pages,issues};
}

