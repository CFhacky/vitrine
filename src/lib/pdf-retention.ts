import { readPart } from "./read-part.ts";
import { checkedBlob } from "./page-digest.ts";
import type { HeldPage } from "./import-journal.ts";
import type { Piece, PieceInput } from "./cabinet-store.ts";
type Source = NonNullable<Piece["pdfSource"]>;

// Holding a page can leave its PDF in the import journal after its last
// visible render is removed. Offer a download without releasing that page.
export function collectPdfOriginals(pages: Piece[], held: Record<string, HeldPage[]>) {
  const originals = new Map<string, { source: Source; heldOnly: boolean }>();
  const seen = new Set<object>();
  function visit(page: Pick<Piece, "pdfSource" | "originals">, heldOnly: boolean) {
    if (!page || seen.has(page)) return;
    seen.add(page);
    const source = page.pdfSource;
    if (
      source?.blob instanceof Blob &&
      typeof source.name === "string" &&
      typeof source.digest === "string" &&
      !originals.has(source.digest)
    )
      originals.set(source.digest, { source, heldOnly });
    if (Array.isArray(page.originals)) {
      for (const child of page.originals) visit(child, heldOnly);
    }
  }
  for (const page of pages) visit(page, false);
  for (const rows of Object.values(held)) {
    for (const row of rows) visit(row.input, true);
  }
  return originals;
}

// An IndexedDB Blob may still depend on its journal record. Detach every
// payload before committing to the cabinet and deleting the held record.
export function copyHeldPage(input: PieceInput): Promise<PieceInput> {
  return copyPayloads(input, true);
}

// Undo must keep the actual bytes of even a damaged image. Preserve its
// recorded digest too, so a later audit will still flag the damage.
export function copyUndoPage(input: Piece & { blob: Blob }) {
  return copyPayloads(input, false);
}

async function copyPayloads<T extends PieceInput>(input: T, verify: boolean): Promise<T> {
  const page = structuredClone(input);
  const copy = async (blob: Blob) => new Blob([await readPart(blob)], { type: blob.type });
  async function detach(part: PieceInput) {
    part.blob = verify && part.sourceDigest
      ? await checkedBlob(part.blob, part.sourceDigest)
      : await copy(part.blob);
    if (part.pdfSource) {
      part.pdfSource.blob = verify
        ? await checkedBlob(part.pdfSource.blob, part.pdfSource.digest)
        : await copy(part.pdfSource.blob);
    }
    // History may intentionally retain damaged originals.
    for (const item of part.imageHistory ?? []) {
      if (item.blob) item.blob = await copy(item.blob);
    }
    for (const child of part.originals ?? []) await detach(child);
  }
  await detach(page);
  return page;
}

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

// A byte-identical PDF can be imported under two different chapter labels.
// Deletion only transfers the original within one sourcePage. An attachment
// on another chapter cannot replace this chapter's original during Undo.
export function pdfSourceKey(sourcePage: string, digest: string) {
  return JSON.stringify([sourcePage, digest]);
}

// During Undo don't write another copy of a source inherited by a survivor.
export function withoutExistingSources<T extends Piece>(page: T, existing: Set<string>): T {
  if (!existing.size) return page;
  const copy = { ...page };
  if (copy.pdfSource && existing.has(pdfSourceKey(copy.sourcePage, copy.pdfSource.digest))) delete copy.pdfSource;
  if (copy.originals)
    copy.originals = copy.originals.map((child) => withoutExistingSources(child, existing));
  return copy;
}

type Row = Piece & { blob: Blob };
type Payload = { holder: { blob?: Blob }; digest?: string };
type Transfers = Map<string, Blob[]>;

// WebKit can lose the backing file when a cursor rewrites an IndexedDB
// Blob. Prepare only the rows inheriting an attachment, outside the write
// transaction. Bind copies to the same ordered pages and image revisions.
// Preserve newer labels, tags and notes from the transaction's live rows.
function transferPlan(row: Row) {
  const payloads: Payload[] = [];
  const identity: unknown[] = [];
  const describe = (blob?: Blob) => blob && [blob.type, blob.size];
  walkPages(row, (part) => {
    const page = part as Row;
    identity.push([
      page.id,
      page.savedAt,
      page.shelfId,
      page.sourcePage,
      page.imageUrl,
      page.imageRevision,
      page.sourceDigest,
      page.width,
      page.height,
      page.mime,
      page.bytes,
      describe(page.blob),
      page.originals?.map((child) => child.id),
      page.imageHistory?.map((item) => [
        item.revision,
        item.sourceDigest,
        item.width,
        item.height,
        item.mime,
        item.bytes,
        item.emptyType,
        describe(item.blob),
      ]),
      page.pdfSource && [page.pdfSource.digest, describe(page.pdfSource.blob)],
    ]);
    payloads.push({ holder: page, digest: page.sourceDigest });
    for (const item of page.imageHistory ?? []) {
      // A repaired page may keep intentionally damaged bytes in history.
      // Its recorded digest describes the expected original, not the damage.
      if (item.blob) payloads.push({ holder: item });
    }
    if (page.pdfSource) payloads.push({ holder: page.pdfSource, digest: page.pdfSource.digest });
  });
  return { key: JSON.stringify(identity), payloads };
}

export async function prepareTransfers(rows: Map<string, Row>, replacingImage = false): Promise<Transfers> {
  const copies: Transfers = new Map();
  for (const row of rows.values()) {
    const { key, payloads } = transferPlan(row);
    const detached: Blob[] = [];
    for (const { holder, digest } of payloads) {
      const blob = holder.blob;
      if (!blob) throw Error("Missing receiving page image.");
      // A repair may be replacing a known damaged image. The caller
      // supplies independently checked replacement bytes in this case.
      if (replacingImage && holder === row) {
        detached.push(blob);
        continue;
      }
      // Legacy originals may have no checksum. Preserve that distinction.
      detached.push(
        digest
          ? await checkedBlob(blob, digest)
          : new Blob([await readPart(blob)], { type: blob.type }),
      );
    }
    copies.set(key, detached);
  }
  return copies;
}

export function applyTransfer(row: Row, copies: Transfers) {
  const { key, payloads } = transferPlan(row);
  const fresh = copies.get(key);
  if (!fresh || fresh.length !== payloads.length) return false;
  payloads.forEach(({ holder }, index) => {
    holder.blob = fresh[index];
  });
  return true;
}

// The deletion and attachment transfer must commit together. Read actual rows
// here because another tab may already have moved the PDF. Nested originals
// must keep their own source so splitting a spread preserves it.
export function deleteAndRetain(store: IDBObjectStore, ids: Set<string>, copies?: Transfers) {
  const updated = new Map<string, Row>();
  const pending = new Map<string, Map<string, Source>>();
  // A missing destination never reaches applyTransfer. Abort if a planned
  // handoff disappeared while the source files were being copied.
  function finish() {
    if (copies && updated.size !== copies.size) store.transaction.abort();
  }
  let remaining = ids.size;
  for (const id of ids) {
    const read = store.get(id);
    read.onsuccess = () => {
      if (read.result)
        walkPages(read.result, (part) => {
          if (!part.pdfSource) return;
          let sources = pending.get(part.sourcePage);
          if (!sources) {
            sources = new Map();
            pending.set(part.sourcePage, sources);
          }
          sources.set(part.pdfSource.digest, part.pdfSource);
        });
      if (--remaining) return;
      if (!pending.size) return finish();
      const scan = store.openCursor();
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) return finish();
        const row: Row = cursor.value;
        if (ids.has(row.id)) {
          cursor.continue();
          return;
        }
        let changed = false;
        walkPages(row, (part) => {
          const waiting = pending.get(part.sourcePage);
          if (!waiting?.size) return;
          if (part.pdfSource) {
            waiting.delete(part.pdfSource.digest);
            if (!waiting.size) pending.delete(part.sourcePage);
            return;
          }
          if (part.originals?.length) return;
          const next = waiting.values().next().value;
          if (!next) return;
          part.pdfSource = next;
          changed = true;
          waiting.delete(next.digest);
          if (!waiting.size) pending.delete(part.sourcePage);
        });
        if (changed) {
          if (copies) {
            if (!applyTransfer(row, copies)) {
              store.transaction.abort();
              return;
            }
            cursor.update(row);
          }
          updated.set(row.id, row);
        }
        if (pending.size) cursor.continue();
        else finish();
      };
    };
    if (copies) store.delete(id);
  }
  return updated;
}
