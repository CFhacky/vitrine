import { openV1Database, storageSession } from "./import-journal.ts";
import { applyTransfer, attachments, copyUndoPage, deleteAndRetain, pdfSourceKey, prepareTransfers, walkPages, withoutExistingSources } from "./pdf-retention";
import { validPageText, type PageText } from "./page-text";
import { editPageLink, pageTargets, restoreTargets } from "./page-targets";
import { inspectRawRecords } from "./audit-storage";
import { checkedBlob, detachStoredBlobs, pageDigest } from "./page-digest";
import { readPart } from "./read-part";
import { sniffImageMime } from "./image-probe";
import { useSyncExternalStore } from "react";
import { sequencePieces } from "@/lib/order";

export const UNSORTED_ID = "unsorted";

export type Shelf = {
  id: string;
  name: string;
  createdAt: number;
};

export type Piece = {
  id: string;
  shelfId: string;
  title: string;
  artist: string;
  notes: string;
  tags: string[];
  sourcePage: string;
  imageUrl: string;
  host: string;
  savedAt: number;
  width: number;
  height: number;
  mime: string;
  bytes: number;
  order: number;
  sourceDigest?: string;
  pageText?: PageText;
  pdfSource?: { blob: Blob; name: string; digest: string };
  imageRevision?: string;
  imageHistory?: SavedImage[];
  originals?: StoredPiece[];
  joinedIds?: string[];
  relinkedIds?: string[];
};

type StoredPiece = Piece & { blob: Blob };

type Snapshot = {
  ready: boolean;
  error: string | null;
  shelves: Shelf[];
  pieces: Piece[];
};

const EMPTY: Snapshot = { ready: false, error: null, shelves: [], pieces: [] };

let snapshot: Snapshot = EMPTY;
const listeners = new Set<() => void>();
const blobs = new Map<string, Blob>();
const objectUrls = new Map<string, string>();
let databasePromise: Promise<IDBDatabase> | null = null;
let bootPromise: Promise<void> | null = null;

storageSession.addEventListener("abort", () => publish(EMPTY), { once: true });

function publish(next: Snapshot) {
  // A transaction that was already committing can finish after versionchange.
  // Do not let its callback republish stale rows or clear the reload notice.
  if (storageSession.aborted) {
    resetImageCache();
    next = { ...EMPTY, ready: true, error: storageSession.reason.message };
  }
  snapshot = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCabinet(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}

export function getCabinetSnapshot(): Snapshot {
  return snapshot;
}

export function pieceBlob(id: string): Blob | null {
  return blobs.get(id) ?? null;
}

// WebKit invalidates file-backed Blobs when the owning row is removed.
// Capture the entire tree before deleting, stitching or splitting. Share
// this detached copy between the undo stack and the next live snapshot.
export async function captureOriginal(piece: Piece, blob: Blob) {
  if (!detachStoredBlobs()) return { piece, blob };
  const { blob: image, ...original } = await copyUndoPage({ ...piece, blob });
  return { piece: original, blob: image };
}

export function nextOrder(shelfId: string): number {
  let max = -1;
  for (const piece of snapshot.pieces) {
    if (piece.shelfId === shelfId && piece.order > max) max = piece.order;
  }
  return max + 1;
}

export function pieceObjectUrl(id: string): string | null {
  const blob = blobs.get(id);
  if (!blob) return null;
  let url = objectUrls.get(id);
  if (!url) {
    url = URL.createObjectURL(blob);
    objectUrls.set(id, url);
  }
  return url;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("The cabinet could not be read."));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("The cabinet could not be saved."));
    tx.onabort = () => reject(tx.error ?? new Error("The cabinet could not be saved."));
  });
}

function explain(error: unknown): Error {
  if (error instanceof DOMException && (error.name === "QuotaExceededError" || error.name === "NS_ERROR_DOM_QUOTA_REACHED")) {
    return new Error("This browser is out of room for more pictures.");
  }
  if (error instanceof Error && error.message) return error;
  return new Error("The cabinet could not be saved.");
}

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("This browser cannot store the cabinet."));
  }
  if (storageSession.aborted) return Promise.reject(storageSession.reason);
  if (!databasePromise) {
    databasePromise = openV1Database("vitrine", (database) => {
      if (!database.objectStoreNames.contains("shelves")) {
        database.createObjectStore("shelves", { keyPath: "id" }).add({
          id: UNSORTED_ID, name: "Unsorted", createdAt: 0,
        });
      }
      if (!database.objectStoreNames.contains("pieces")) {
        database.createObjectStore("pieces", { keyPath: "id" });
      }
    }).catch((err) => {
      databasePromise = null;
      throw err ?? new Error("This browser cannot store the cabinet.");
    });
  }
  return databasePromise;
}

function knownShelf(id: string, shelves: Shelf[]): string {
  return shelves.some((shelf) => shelf.id === id) ? id : UNSORTED_ID;
}

export async function readRawCabinet() {
  const database = await openDb();
  const tx = database.transaction(["shelves","pieces"], "readonly");
  const [shelves,rows] = await Promise.all([
    request<unknown[]>(tx.objectStore("shelves").getAll()),
    request<unknown[]>(tx.objectStore("pieces").getAll()),
    transactionDone(tx),
  ]);
  const result = inspectRawRecords(shelves, rows);
  if (!result.shelves.some(s => s.id === UNSORTED_ID)) {
    result.issues.push({severity:"warning", detail:"Missing default shelf. Showing an unsaved fallback."});
    result.shelves.unshift({id:UNSORTED_ID,name:"Unsorted",createdAt:0});
  }
  return result;
}

// Old rows may omit tags and order. Reapply the same display defaults
// when an edit, repair or split publishes raw metadata after initial load.
// Never normalize the stored row or an embedded original just to display it.
function displayPiece(piece: Piece, order = piece.order ?? 0): Piece {
  if (piece.tags !== undefined && piece.order === order) return piece;
  return { ...piece, tags: piece.tags ?? [], order };
}

// Edits receive a displayed page, but their write guard must still match the
// exact stored shelf. Never treat two missing shelf IDs as equivalent.
const fallbackShelves = new WeakMap<ImageGuard, string>();

function storedPlacement(guard: ImageGuard): ImageGuard {
  const shelfId = fallbackShelves.get(guard);
  return shelfId === undefined ? guard : { ...guard, shelfId };
}

async function load() {
  const {shelves,pages} = await readRawCabinet();
  const missing = new Map<string, string>();
  const pieces: Piece[] = [];
  const shelfIds = new Set(shelves.map(shelf => shelf.id));
  resetImageCache();
  for (const row of pages) {
    const { blob, ...piece } = row;
    blobs.set(piece.id,blob);
    if (!shelfIds.has(piece.shelfId)) {
      missing.set(piece.id, piece.shelfId);
      piece.shelfId = UNSORTED_ID;
    }
    pieces.push(displayPiece(piece));
  }
  // The display ordering and fallback shelf are not repairs. Never rewrite a
  // potentially damaged source record merely because the library was opened.
  const ordered = sequencePieces(pieces).pieces;
  if (missing.size) {
    for (const piece of ordered) {
      const original = missing.get(piece.id);
      if (original !== undefined) fallbackShelves.set(piece, original);
    }
  }
  publish({ ready: true, error: null, shelves, pieces: ordered });
}

// Refresh placements and shelf IDs when taking over from a different tab.
export async function refreshForImport() {
  await bootCabinet();
  await load();
}

export function bootCabinet() {
  if (bootPromise) return bootPromise;
  bootPromise = load().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "The cabinet could not be opened.";
    publish({ ready: true, error: message, shelves: [], pieces: [] });
  });
  return bootPromise;
}

const pendingShelves = new Map<string, Promise<Shelf>>();

function importShelfName(name: string) {
  return name.trim().replace(/\s+/g, " ").slice(0, 40) || "Series";
}

export async function ensureShelf(name: string): Promise<Shelf> {
  if (bootPromise) await bootPromise;
  const clean = importShelfName(name);
  const key = clean.toLowerCase();
  const existing = snapshot.shelves.find((shelf) => shelf.name.toLowerCase() === key);
  if (existing) return existing;
  const inflight = pendingShelves.get(key);
  if (inflight) return inflight;
  const promise = (async () => {
    const again = snapshot.shelves.find((shelf) => shelf.name.toLowerCase() === key);
    if (again) return again;
    return addShelf(clean);
  })().finally(() => {
    pendingShelves.delete(key);
  });
  pendingShelves.set(key, promise);
  return promise;
}

export async function addShelf(name: string): Promise<Shelf> {
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!clean) throw new Error("Name the shelf first.");
  if (snapshot.shelves.some((shelf) => shelf.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error("A shelf already has that name.");
  }
  const shelf: Shelf = { id: crypto.randomUUID(), name: clean, createdAt: Date.now() };
  const database = await openDb();
  const tx = database.transaction("shelves", "readwrite");
  tx.objectStore("shelves").put(shelf);
  try {
    await transactionDone(tx);
  } catch (error) {
    throw explain(error);
  }
  publish({ ...snapshot, shelves: [...snapshot.shelves, shelf] });
  return shelf;
}

export async function renameShelf(id: string, name: string) {
  if (id === UNSORTED_ID) return;
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!clean) throw new Error("Name the shelf first.");
  if (snapshot.shelves.some((shelf) => shelf.id !== id && shelf.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error("A shelf already has that name.");
  }
  const current = snapshot.shelves.find((shelf) => shelf.id === id);
  if (!current) return;
  const next = { ...current, name: clean };
  const database = await openDb();
  const tx = database.transaction("shelves", "readwrite");
  tx.objectStore("shelves").put(next);
  await transactionDone(tx);
  publish({
    ...snapshot,
    shelves: snapshot.shelves.map((shelf) => (shelf.id === id ? next : shelf)),
  });
}

export async function removeShelf(id: string) {
  if (id === UNSORTED_ID) return;
  const expected = snapshot.shelves.find((shelf) => shelf.id === id);
  if (!expected) return;
  const database = await openDb();
  const moving = new Map<string, StoredPiece>();
  const changed = () => Error("Shelf changed. Reload the cabinet and try again.");

  // The first scan includes arrivals that this tab has not seen. Detach
  // their payloads outside the transaction, then verify every membership
  // and revision again under the same lock as the shelf deletion.
  async function scan(copies?: Awaited<ReturnType<typeof prepareTransfers>>) {
    const tx = database.transaction(["shelves", "pieces"], copies ? "readwrite" : "readonly");
    const done = transactionDone(tx);
    const shelves = tx.objectStore("shelves");
    const selected = shelves.get(id);
    const fallback = shelves.get(UNSORTED_ID);
    const cursor = tx.objectStore("pieces").openCursor();
    let count = 0;
    let failure: unknown;
    cursor.onsuccess = () => {
      try {
        const current = cursor.result;
        if (!current) {
          const live = selected.result as Shelf | undefined;
          if (!live || live.name !== expected?.name || live.createdAt !== expected?.createdAt ||
              !fallback.result || count !== moving.size) throw changed();
          if (copies) shelves.delete(id);
          return;
        }
        const row: StoredPiece = current.value;
        const members: Piece[] = [];
        walkPages(row, (part) => {
          if (part.shelfId === id) members.push(part);
        });
        if (members.length) {
          count++;
          if (copies) {
            if (!moving.has(row.id) || !applyTransfer(row, copies)) throw changed();
            for (const member of members) member.shelfId = UNSORTED_ID;
            current.update(row);
          } else moving.set(row.id, row);
        }
        current.continue();
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    try {
      await done;
    } catch (error) {
      throw explain(failure ?? error);
    }
  }
  await scan();
  await scan(await prepareTransfers(moving));
  // Refresh moved, deleted and newly arrived rows from durable storage.
  for (const piece of snapshot.pieces)
    if (piece.shelfId === id || moving.has(piece.id)) releaseBlob(piece.id);
  moving.clear();
  await load();
}

export type PieceInput = Omit<Piece, "id" | "savedAt" | "bytes" | "order"> & {
  blob: Blob;
  order?: number;
};

// Check the source rows in the same write transaction as the replacement.
// A stale tab must never replace a repaired, moved or already restored page.
function guardReplacement(store: IDBObjectStore, expected: Piece) {
  const read = store.get(expected.id);
  read.onsuccess = () => {
    const row: StoredPiece | undefined = read.result;
    if (!row || !sameImage(row, expected) ||
        row.title !== expected.title || row.artist !== expected.artist || row.notes !== expected.notes ||
        attachments(row) !== attachments(expected) ||
        JSON.stringify(row.pageText) !== JSON.stringify(expected.pageText) ||
        JSON.stringify(row.tags ?? []) !== JSON.stringify(expected.tags) ||
        JSON.stringify(row.relinkedIds) !== JSON.stringify(expected.relinkedIds) ||
        JSON.stringify(row.joinedIds) !== JSON.stringify(expected.joinedIds)) {
      store.transaction.abort();
    }
  };
}

// A new book shelf and its pages have one commit point. A cancelled
// import must not leave an empty shelf or publish the prepared pages later.
export async function saveLocalBook(name: string, pages: Omit<PieceInput, "shelfId">[], signal?: AbortSignal) {
  if (bootPromise) await bootPromise;
  signal?.throwIfAborted();
  const clean = importShelfName(name);
  const existing = snapshot.shelves.find(s => s.name.toLowerCase() === clean.toLowerCase());
  const shelf = existing ?? { id: crypto.randomUUID(), name: clean, createdAt: Date.now() };
  const inputs = pages.map(page => ({ ...page, shelfId: shelf.id }));
  const added = await writeBatch(inputs, [], { shelf, create: !existing, signal });
  return { shelf, added };
}

export function addPiecesBatch(inputs: PieceInput[], replacedIds: string[] = []): Promise<Piece[]> {
  return writeBatch(inputs, replacedIds);
}

async function writeBatch(
  inputs: PieceInput[], replacedIds: string[],
  book?: { shelf: Shelf; create: boolean; signal?: AbortSignal },
): Promise<Piece[]> {
  if (inputs.length === 0) return [];
  if (bootPromise) await bootPromise;
  const replaced = new Set(replacedIds);
  const existingKeys = new Set(
    snapshot.pieces
      .filter((piece) => !replaced.has(piece.id) && piece.imageUrl.length > 0)
      .map((piece) => `${piece.shelfId}\n${piece.sourcePage}\n${piece.imageUrl}`),
  );
  const now = Date.now();
  const created: { piece: Piece; blob: Blob }[] = [];
  for (let index = 0; index < inputs.length; index += 1) {
    const input = inputs[index];
    if (!input) continue;
    const shelfId = book?.shelf.id ?? knownShelf(input.shelfId, snapshot.shelves);
    if (input.imageUrl) {
      const key = `${shelfId}\n${input.sourcePage}\n${input.imageUrl}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
    }
    const piece: Piece = {
      id: crypto.randomUUID(),
      shelfId,
      sourceDigest: input.sourceDigest,
      ...(input.pageText && {pageText:input.pageText}),
      ...(input.pdfSource && {pdfSource:input.pdfSource}),
      imageRevision: input.imageRevision,
      imageHistory: input.imageHistory,
      originals: input.originals,
      ...(input.joinedIds && { joinedIds: input.joinedIds }),
      ...(input.relinkedIds && { relinkedIds: input.relinkedIds }),
      title: input.title.trim().slice(0, 140) || "Untitled",
      artist: input.artist.trim().slice(0, 120),
      notes: input.notes.trim().slice(0, 2000),
      tags: input.tags ?? [],
      sourcePage: input.sourcePage,
      imageUrl: input.imageUrl,
      host: input.host,
      savedAt: now + index,
      width: input.width,
      height: input.height,
      mime: input.mime,
      bytes: input.blob.size,
      order: input.order ?? now + index,
    };
    created.push({ piece, blob: input.blob });
  }
  if (replaced.size && created.length !== inputs.length) throw new Error("Stitch conflict. Originals were kept.");
  if (created.length === 0) return [];
  // A stale tab can still select a shelf another tab has removed. Check
  // every destination, including stitched originals, under the write lock.
  // Moving a partial batch to Unsorted would bypass duplicate detection.
  const destinations = new Set<string>();
  const inherited = new Set<string>();
  for (const { piece } of created) {
    walkPages(piece, (part) => destinations.add(part.shelfId));
    // Restoring a held join can also restore notebook targets. A stale
    // reviewer must not claim an ID already relinked to a visible page.
    // A stitch replaces its existing owners under guardReplacement below.
    if (replaced.size || !(piece.originals?.length || piece.joinedIds?.length || piece.relinkedIds?.length)) continue;
    for (const { id } of pageTargets(piece)) {
      if (id === piece.id) continue;
      if (inherited.has(id)) throw Error("Two incoming pages claim the same notebook link.");
      inherited.add(id);
    }
  }
  const database = await openDb();
  const signal = book?.signal;
  signal?.throwIfAborted();
  const tx = database.transaction(["pieces", "shelves"], "readwrite");
  const store = tx.objectStore("pieces");
  const shelves = tx.objectStore("shelves");
  let failure: Error | undefined;
  if (book) {
    // A peer may have added, removed or renamed the destination while
    // rendering. Never redirect this batch or create another same-name shelf.
    const current = shelves.getAll();
    current.onsuccess = () => {
      const matches = current.result.filter(s =>
        typeof s?.name === "string" && s.name.toLowerCase() === book.shelf.name.toLowerCase());
      if (book.create ? matches.length !== 0 : matches.length !== 1 || matches[0].id !== book.shelf.id) {
        failure = Error("Shelf changed. Reload the cabinet and try again.");
        tx.abort();
      } else if (book.create) shelves.add(book.shelf);
    };
    destinations.delete(book.shelf.id);
  }
  for (const id of destinations) {
    const target = shelves.getKey(id);
    target.onsuccess = () => {
      if (target.result !== id) {
        failure = Error("Shelf changed. Reload the cabinet and try again.");
        tx.abort();
      }
    };
  }
  for (const row of created) {
    for (const original of row.piece.originals ?? []) {
      if (replaced.has(original.id)) guardReplacement(store, original);
    }
  }
  for (const id of replaced) store.delete(id);
  const write = () => {
    for (const row of created) store.put({ ...row.piece, blob: row.blob });
  };
  if (inherited.size) requireFreeIds(store, inherited, write, error => {
    failure = explain(error);
    tx.abort();
  });
  else {
    try { write(); }
    catch (error) {
      tx.abort();
      throw error;
    }
  }
  const stop = () => {
    // A transaction that has already committed cannot be cancelled. Report
    // that successful save normally, even before oncomplete is dispatched.
    try { tx.abort(); } catch { /* already committed or aborted */ }
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  try {
    await transactionDone(tx);
  } catch (error) {
    signal?.throwIfAborted();
    throw explain(failure ?? error);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  for (const id of replaced) releaseBlob(id);
  for (const row of created) blobs.set(row.piece.id, row.blob);
  const added = created.map((row) => row.piece);
  publish({
    ...snapshot,
    shelves: book?.create ? [...snapshot.shelves, book.shelf] : snapshot.shelves,
    pieces: [...added, ...snapshot.pieces.filter(p => !replaced.has(p.id))],
  });
  void navigator.storage?.persist?.();
  return added;
}

export async function addPiece(input: PieceInput): Promise<Piece> {
  const [piece] = await addPiecesBatch([input]);
  if (!piece) throw new Error("The picture was already saved.");
  return piece;
}

// Rewriting an IndexedDB Blob into its own record can leave an unreadable
// file after WebKit restarts. Prepare independent images, history and PDF
// originals outside the write transaction. Never write stale metadata back.
// Chromium and Firefox can reuse their live blobs without buffering a
// second copy of a potentially large multi-selection.
async function prepareEdit(database: IDBDatabase, ids: Set<string>, replacingImage = false) {
  if (!detachStoredBlobs()) return;
  const scan = database.transaction("pieces", "readonly");
  const store = scan.objectStore("pieces");
  const plan = new Map<string, StoredPiece>();
  for (const id of ids) {
    const read = store.get(id);
    read.onsuccess = () => {
      if (read.result) plan.set(id, read.result);
    };
  }
  await transactionDone(scan);
  return prepareTransfers(plan, replacingImage);
}

function detachEdit(row: StoredPiece, copies: Awaited<ReturnType<typeof prepareEdit>>) {
  if (copies && !applyTransfer(row, copies))
    throw Error("The page changed. Reload and retry your edit.");
}

// Metadata changes cannot carry cached image bytes back into storage. A different
// tab may have repaired that page, stitched it or removed it since this tab opened.
async function editStoredRows(ids:string[], change:(row:StoredPiece,shelves:Shelf[])=>StoredPiece) {
  if(!ids.length) return;
  const database=await openDb();
  const touched = new Set(ids);
  const copies = await prepareEdit(database, touched);
  const tx=database.transaction(["pieces","shelves"],"readwrite");
  const done=transactionDone(tx);
  const shelves=tx.objectStore("shelves").getAll();
  const store=tx.objectStore("pieces");
  const latest=new Map<string,StoredPiece>();
  let failure:unknown;
  for(const id of touched){
    const read=store.get(id);
    read.onsuccess=()=>{
      try {
        if(!read.result) return;
        const current = read.result as StoredPiece;
        detachEdit(current, copies);
        const next=change(current,shelves.result);
        if(current!==next) store.put(next);
        latest.set(id,next);
      } catch (error) { failure=error; tx.abort(); }
    };
  }
  try {await done;} catch(error){throw explain(failure??error);}

  // Positions are relative to the displayed shelf. A local or peer move
  // must rebuild both shelves from raw order, just like a cold start.
  const placementChanged = snapshot.pieces.some((piece) => {
    const row = latest.get(piece.id);
    return row && row.shelfId !== piece.shelfId;
  });
  if (placementChanged && !storageSession.aborted) return load();

  const pieces=snapshot.pieces.flatMap(piece=>{
    if(!touched.has(piece.id)) return [piece];
    const row=latest.get(piece.id);
    if(!row){releaseBlob(piece.id);return [];}
    const {blob,...metadata}=row;
    if(!(blob instanceof Blob))return [piece];
    releaseBlob(piece.id);
    blobs.set(piece.id,blob);
    return [displayPiece(metadata, piece.order)];
  });
  publish({...snapshot,pieces});
}

export async function updatePiece(
  id: string,
  patch: Partial<Pick<Piece, "shelfId" | "title" | "artist" | "notes" | "tags">>,
  expected?: Piece,
) {
  await editStoredRows([id], (current, shelves) => {
    // The inspector may be editing an old draft. Compare only the fields
    // being saved so independent annotations can still merge.
    if (expected && (
      expected.id !== id ||
      (patch.title !== undefined && expected.title !== current.title) ||
      (patch.artist !== undefined && expected.artist !== current.artist) ||
      (patch.notes !== undefined && expected.notes !== current.notes) ||
      (patch.shelfId !== undefined && storedPlacement(expected).shelfId !== current.shelfId) ||
      (patch.tags !== undefined && JSON.stringify(expected.tags) !== JSON.stringify(current.tags ?? []))
    )) throw Error("This field changed in another tab. Copy your draft and reload to review it.");

    // A one-field save must not truncate other labels or add omitted
    // legacy defaults to storage. The transaction read the latest row.
    const next = { ...current };
    if (patch.title !== undefined) next.title = patch.title.trim().slice(0, 140) || "Untitled";
    if (patch.artist !== undefined) next.artist = patch.artist.trim().slice(0, 120);
    if (patch.notes !== undefined) next.notes = patch.notes.trim().slice(0, 2000);
    if (patch.shelfId !== undefined) next.shelfId = knownShelf(patch.shelfId, shelves);
    if (patch.tags !== undefined)
      next.tags = patch.tags.map((tag) => tag.trim().slice(0, 24)).filter(Boolean).slice(0, 12);
    return next;
  });
}

export async function movePieces(ids: string[], shelfId: string) {
  await editStoredRows(ids,(current,shelves)=>({...current,shelfId:knownShelf(shelfId,shelves)}));
}

export async function tagPieces(ids: string[], tag: string) {
  const clean = tag.trim().slice(0, 24);
  if (!clean) return;
  await editStoredRows(ids,current=>{
    const tags=current.tags??[];
    if (tags.length >= 12 || tags.some((item) => item.toLowerCase() === clean.toLowerCase()))
      return current;
    return { ...current, tags: [...tags, clean] };
  });
}

// A missing reference could be a nested original or a link claimed by a
// second tab. Check every active owner in the same transaction as the write.
// Batches bound the number of image handles held during the check.
function requireFreeIds(store: IDBObjectStore, ids: Set<string>, write: () => void, fail: (error: unknown) => void, sources?: Set<string>) {
  function scan(range?: IDBKeyRange) {
    const read = store.getAll(range, 128);
    read.onsuccess = () => {
      try {
        const rows = read.result as StoredPiece[];
        for (const row of rows) {
          if(sources) walkPages(row, part=>{ if(part.pdfSource) sources.add(pdfSourceKey(part.sourcePage, part.pdfSource.digest)); });
          if (pageTargets(row).some((target) => ids.has(target.id))) {
            throw Error("This page ID is already in use. Reload and check the notebook.");
          }
        }
        if (rows.length === 128) scan(IDBKeyRange.lowerBound(rows[127].id, true));
        else write();
      } catch (error) {
        fail(error);
      }
    };
  }
  scan();
}

export async function changePageLink(expected: Piece, id: string, unlink: boolean) {
  const db = await openDb();
  const copies = await prepareEdit(db, new Set([expected.id]));
  const tx = db.transaction("pieces", "readwrite");
  const store = tx.objectStore("pieces");
  const done = transactionDone(tx);
  let updated: StoredPiece | undefined;
  let failure: unknown;
  const fail = (error: unknown) => {
    failure = error;
    tx.abort();
  };
  const write = () => {
    const read = store.get(expected.id);
    read.onsuccess = () => {
      try {
        const row: StoredPiece = read.result;
        if (!sameImage(row, expected) || row.title !== expected.title ||
            JSON.stringify(row.relinkedIds) !== JSON.stringify(expected.relinkedIds)) {
          throw Error("The destination changed. Reload and check the page.");
        }
        detachEdit(row, copies);
        updated = editPageLink(row, id, unlink);
        store.put(updated);
      } catch (error) {
        fail(error);
      }
    };
  };
  if (unlink) write();
  else requireFreeIds(store, new Set([id]), write, fail);
  try { await done; } catch (error) { throw explain(failure ?? error); }
  if (!updated) throw Error("Could not save the page link.");
  const { blob, ...piece } = updated;
  releaseBlob(piece.id);
  blobs.set(piece.id, blob);
  publish({ ...snapshot, pieces: snapshot.pieces.map((p) =>
    p.id === piece.id ? displayPiece(piece, p.order) : p
  ) });
}

// Undo may be the only remaining copy. Use the current default shelf when
// a peer retired its destination, including beneath a stitched page. Copy
// metadata so a failed transaction leaves the undo entry or backup intact.
function restoredPlacement<T extends Piece>(piece: T, shelves: Set<string>): T {
  const shelfId = shelves.has(piece.shelfId) ? piece.shelfId : UNSORTED_ID;
  if (!shelves.has(shelfId)) throw Error("Missing default shelf. Restore cancelled.");
  const next = { ...piece, shelfId };
  if (piece.originals) next.originals = piece.originals.map((row) => restoredPlacement(row, shelves));
  return next;
}

export async function restorePieces(rows: { piece: Piece; blob: Blob }[], removeIds: string[] = []): Promise<void> {
  if (rows.length === 0) return;
  const replaced = new Set(removeIds);
  const joined = snapshot.pieces.filter(piece => replaced.has(piece.id));
  if (joined.length !== replaced.size) throw Error("Page changed. Reload the chapter.");
  if (joined.length) {
    // A later deletion can transfer a PDF into a nested original after the
    // stitch Undo entry was captured. Refresh just those changed originals
    // before the write lock. guardReplacement rechecks ownership on commit.
    const originals = new Map(joined.flatMap(parent =>
      (parent.originals ?? []).map(original => [original.id, { original, parent }] as const)));
    const retainedParentPdf = new Map<Piece, NonNullable<Piece["pdfSource"]>>();
    for (const parent of joined) {
      if (!parent.pdfSource) continue;
      let owned = false;
      for (const original of parent.originals ?? []) {
        walkPages(original, (part) => {
          if (part.sourcePage === parent.sourcePage && part.pdfSource?.digest === parent.pdfSource!.digest) {
            owned = true;
          }
        });
      }
      if (!owned) retainedParentPdf.set(parent, parent.pdfSource);
    }
    const split = [];
    for (let row of rows) {
      const current = originals.get(row.piece.id);
      if (!current) throw Error("Original changed. Reload the chapter.");
      originals.delete(row.piece.id);
      const { original, parent } = current;
      if (attachments(original) !== attachments(row.piece)) {
        const { blob, ...piece } = original;
        row = await captureOriginal(piece, blob);
      }
      const parentPdf = retainedParentPdf.get(parent);
      if (parentPdf && !row.piece.originals?.length && !row.piece.pdfSource && row.piece.sourcePage === parent.sourcePage) {
        const blob = new Blob([await readPart(parentPdf.blob)], { type: parentPdf.blob.type });
        row = { ...row, piece: { ...row.piece, pdfSource: { ...parentPdf, blob } } };
        retainedParentPdf.delete(parent);
      }
      split.push(parent.originals?.[0] === original
        ? { ...row, piece: restoreTargets(row.piece, parent) }
        : row);
    }
    if (originals.size) throw Error("Missing original. Reload the chapter.");
    rows = split;
  }
  const database = await openDb();
  const tx = database.transaction(["pieces", "shelves"], "readwrite");
  const done = transactionDone(tx);
  const store = tx.objectStore("pieces");
  const current = tx.objectStore("shelves").getAll();
  let shelves: Shelf[] = [];
  let failure: unknown;
  const fail = (error: unknown) => {
    failure = error;
    tx.abort();
  };
  current.onsuccess = () => {
    try {
      shelves = inspectRawRecords(current.result, []).shelves;
      const destinations = new Set(shelves.map((shelf) => shelf.id));
      rows = rows.map(({piece, blob}) => ({ piece: restoredPlacement(piece, destinations), blob }));
      for (const piece of joined) guardReplacement(store, piece);
      for (const id of replaced) store.delete(id);
      const sources = new Set<string>();
      const write = () => {
        if (sources.size) rows = rows.map(({piece, blob}) => ({piece: withoutExistingSources(piece, sources), blob}));
        for (const row of rows) store.add({ ...row.piece, blob: row.blob });
      };
      // A deleted page may have been manually linked elsewhere before Undo.
      if (joined.length) write();
      else requireFreeIds(store, new Set(rows.flatMap(({piece}) => pageTargets(piece).map(t => t.id))), write, fail, sources);
    } catch (error) {
      fail(error);
    }
  };
  try {
    await done;
  } catch (error) {
    throw explain(failure ?? error);
  }
  for (const id of replaced) releaseBlob(id);
  for (const row of rows) blobs.set(row.piece.id, row.blob);
  const have = new Set(snapshot.pieces.map((piece) => piece.id));
  const added = rows.map((row) => displayPiece(row.piece)).filter((piece) => !have.has(piece.id));
  publish({ ...snapshot, shelves, pieces: [...added, ...snapshot.pieces.filter(p => !replaced.has(p.id))] });
}


export async function clearAllPieces(expected = snapshot): Promise<void> {
  // A peer may have committed an import before this tab took the clear lock.
  // Check the displayed shelves and page IDs under the deletion transaction.
  // Only fetch keys for pages, including at most one unexpected arrival.
  const database = await openDb();
  const shelves = new Map(expected.shelves.map(shelf => [shelf.id, shelf]));
  const ids = new Set(expected.pieces.map(piece => piece.id));
  const tx = database.transaction(["pieces", "shelves"], "readwrite");
  const done = transactionDone(tx);
  const shelfStore = tx.objectStore("shelves");
  const pieces = tx.objectStore("pieces");
  const current = shelfStore.getAll(undefined, shelves.size + 1);
  const keys = pieces.getAllKeys(undefined, ids.size + 1);
  let failure: unknown;
  keys.onsuccess = () => {
    try {
      const changedShelf = current.result.some((row: Shelf) => {
        const prior = shelves.get(row.id);
        return !prior || prior.name !== row.name || prior.createdAt !== row.createdAt;
      });
      if (!expected.ready || expected.error || changedShelf || current.result.length !== shelves.size ||
          keys.result.length !== ids.size || keys.result.some(key => typeof key !== "string" || !ids.has(key))) {
        throw Error("Cabinet changed or contains unreadable records. Reload and review before clearing.");
      }
      if (detachStoredBlobs()) {
        // On WebKit, clear() can leave every IndexedDB Blob file behind
        // after restart. Delete live keys in this same transaction.
        for (const key of keys.result) pieces.delete(key);
      } else pieces.clear();
      for (const id of shelves.keys()) {
        if (id !== UNSORTED_ID) shelfStore.delete(id);
      }
    } catch (error) {
      failure = error;
      tx.abort();
    }
  };
  try {
    await done;
  } catch (error) {
    throw explain(failure ?? error);
  }
  resetImageCache();
  publish({
    ...snapshot,
    shelves: snapshot.shelves.filter((shelf) => shelf.id === UNSORTED_ID),
    pieces: [],
  });
}

export async function removePieces(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const database = await openDb();
  const scan = database.transaction("pieces", "readonly");
  const plan = deleteAndRetain(scan.objectStore("pieces"), idSet);
  await transactionDone(scan);
  const copies = await prepareTransfers(plan);
  const tx = database.transaction("pieces", "readwrite");
  const store = tx.objectStore("pieces");
  const retained = deleteAndRetain(store, idSet, copies);
  await transactionDone(tx);
  for (const id of idSet) {
    const url = objectUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    objectUrls.delete(id);
    blobs.delete(id);
  }
  const pieces=snapshot.pieces.filter(piece=>!idSet.has(piece.id)).map(piece=>{
    const saved=retained.get(piece.id);
    if(!saved) return piece;
    const {blob,...latest}=saved;
    releaseBlob(piece.id);
    blobs.set(piece.id,blob);
    return displayPiece(latest, piece.order);
  });
  publish({ ...snapshot, pieces });
}

export async function removePiece(id: string) {
  await removePieces([id]);
}


// A peer can repair or remove a page without changing its ID. A fresh
// IndexedDB snapshot must never publish object URLs from the prior rows.
function resetImageCache() {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
  blobs.clear();
}

function releaseBlob(id: string) {
  const url = objectUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  objectUrls.delete(id);
  blobs.delete(id);
}

// The default shelf survives normal edits, even when all pictures are deleted.
// Read the receipt directly since it is intentionally absent from the UI and backups.
export async function hasCabinetCommit(restoreId: string) {
  const db = await openDb();
  const tx = db.transaction("shelves");
  const [shelf] = await Promise.all([
    request(tx.objectStore("shelves").get(UNSORTED_ID)),
    transactionDone(tx),
  ]);
  return shelf?._restoreId === restoreId;
}

// Only retire the receipt after the rollback plan is durably gone. A
// leftover receipt is harmless and never appears in exported shelves.
export async function retireCabinetCommit(restoreId: string) {
  const db = await openDb();
  const tx = db.transaction("shelves", "readwrite");
  const store = tx.objectStore("shelves");
  const read = store.get(UNSORTED_ID);
  read.onsuccess = () => {
    if (read.result?._restoreId !== restoreId) return;
    delete read.result._restoreId;
    store.put(read.result);
  };
  await transactionDone(tx);
}

export async function restoreEmptyCabinet(shelves: Shelf[], pages: StoredPiece[], restoreId: string) {
  const destinations = new Set(shelves.map((shelf) => shelf.id));
  if (!destinations.has(UNSORTED_ID) || destinations.size !== shelves.length ||
      inspectRawRecords(shelves,pages).issues.some(i=>i.severity === "error") ||
      pages.some((page) => !destinations.has(page.shelfId))) {
    throw Error("Malformed backup records. Restore cancelled.");
  }
  // Older backups can contain nested originals from a removed shelf.
  pages = pages.map((page) => restoredPlacement(page, destinations));
  shelves = shelves.map((shelf) => ({ ...shelf }));
  const db = await openDb();
  const tx = db.transaction(["pieces", "shelves"], "readwrite", { durability: "strict" });
  const done = transactionDone(tx);
  const store = tx.objectStore("pieces");
  const count = store.count();
  const currentShelves = tx.objectStore("shelves").getAll();
  currentShelves.onsuccess = () => {
    const current = inspectRawRecords(currentShelves.result, []);
    if (count.result || current.issues.length || current.shelves.some(s => s.id !== UNSORTED_ID)) return tx.abort();
    try {
      for (const shelf of shelves) {
        tx.objectStore("shelves").put(shelf.id === UNSORTED_ID ? { ...shelf, _restoreId: restoreId } : shelf);
      }
      for (const page of pages) store.add(page);
    } catch {
      tx.abort();
    }
  };
  // The caller reloads the page after commit. A later view refresh failure
  // must never be mistaken for a failed durable write and trigger rollback.
  await done;
}

type ImageMetadata = Pick<Piece, "width" | "height" | "bytes" | "mime" | "sourceDigest">;
type SavedImage = ImageMetadata & {
  revision: string;
  blob?: Blob;
  emptyType?: string;
};

type ImageGuard = Pick<Piece, "id" | "imageRevision" | "savedAt" | "sourceDigest" | "imageUrl" | "sourcePage" | "shelfId">;
function sameImage(row: StoredPiece | undefined, guard: ImageGuard) {
  return row && row.id === guard.id && row.savedAt === guard.savedAt &&
    row.shelfId === guard.shelfId && row.imageRevision === guard.imageRevision &&
    row.sourcePage === guard.sourcePage && row.imageUrl === guard.imageUrl &&
    row.sourceDigest === guard.sourceDigest && row.blob instanceof Blob;
}

// Read the newest row inside the write transaction. Keep its labels, position,
// original source references and any intervening note changes. The blob cache
// and UI are updated only once the browser confirms a successful commit.
async function changeImage(guard: ImageGuard, transform: (row: StoredPiece) => StoredPiece, signal?: AbortSignal) {
  const db = await openDb();
  signal?.throwIfAborted();
  // The transform supplies fresh bytes for the current image. Detach
  // everything else, including older repairs and embedded PDF sources.
  const copies = await prepareEdit(db, new Set([guard.id]), true);
  signal?.throwIfAborted();
  const tx = db.transaction("pieces","readwrite");
  const done = transactionDone(tx);
  const store = tx.objectStore("pieces");
  const get = store.get(guard.id);
  let updated: StoredPiece | undefined;
  let failure: unknown;
  get.onsuccess = () => {
    try {
      if (!sameImage(get.result,guard)) throw Error("Page changed. Verify again before editing.");
      detachEdit(get.result, copies);
      updated = transform(get.result);
      store.put(updated);
    } catch (error) {
      failure = error;
      tx.abort();
    }
  };
  const cancel = () => {
    // Once the transaction has committed, report success even if its
    // completion event is still waiting for the main thread.
    try {
      tx.abort();
      failure = signal?.reason;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try { await done; } catch (error) { throw explain(failure ?? error); }
  finally { signal?.removeEventListener("abort", cancel); }
  if (!updated) throw Error("Image update did not finish.");
  if (!storageSession.aborted && knownShelf(updated.shelfId, snapshot.shelves) !== updated.shelfId)
    return load();
  const {blob,...piece} = updated;
  releaseBlob(piece.id);
  blobs.set(piece.id, blob);
  publish({...snapshot,pieces:snapshot.pieces.map(p =>
    p.id === piece.id ? displayPiece(piece, p.order) : p
  )});
}

export async function savePageText(guard: Piece, pageText: PageText, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!validPageText(pageText) || pageText.digest !== guard.sourceDigest)
    throw Error("Text does not match the page.");
  const source = pieceBlob(guard.id);
  if (!source) throw Error("Page changed. Verify again before editing.");
  const blob = await checkedBlob(source, pageText.digest);
  await changeImage(storedPlacement(guard), row => {
    if (row.pageText?.digest === pageText.digest && row.pageText.source === "pdf")
      throw Error("This page already has PDF text.");
    if (JSON.stringify(row.pageText) !== JSON.stringify(guard.pageText))
      throw Error("Text changed during recognition. Reload to review the saved result.");
    // A title can change chapter membership or page order while OCR runs.
    // Keep unrelated metadata from the current row.
    if (row.title !== guard.title || row.blob.size !== blob.size || row.blob.type !== blob.type)
      throw Error("Page changed. Verify again before editing.");
    return {...row, blob, pageText};
  }, signal);
}

// Files can disappear between choosing and confirming a replacement. Keep
// platform error details (including local paths) out of the repair dialog.
export class ReplacementReadError extends Error {}

async function replacementBytes(file: File, length = file.size) {
  try {
    const part = length === file.size ? file : file.slice(0, length);
    const bytes = await part.arrayBuffer();
    if (bytes.byteLength === length) return bytes;
  } catch {
    // A failed read and a truncated read both require a new selection.
  }
  throw new ReplacementReadError("Could not read the replacement image. Original retained. Check access and choose the file again.");
}

export async function replaceDamagedImage(guard: ImageGuard, originalHash:string, file:File) {
  if (!file.size) throw Error("Choose a nonempty image.");
  const type = sniffImageMime(new Uint8Array(await replacementBytes(file, Math.min(32, file.size))));
  if (!type) throw Error("Choose a JPEG, PNG, WebP, GIF, AVIF or BMP image.");
  // A replacement retains the original in history and needs all its own bytes.
  // Browser estimates are advisory. The actual transaction can still abort.
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
  if (estimate?.quota && estimate.usage !== undefined && file.size > estimate.quota-estimate.usage) {
    throw Error("Insufficient browser quota to keep both copies. Original retained.");
  }
  const blob = new Blob([await replacementBytes(file)], {type});
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw Error("That image cannot be decoded. Original retained."); }
  const {width,height} = bitmap;
  bitmap.close();
  const digest = await pageDigest(blob);
  if (digest === originalHash) throw Error("The chosen file matches the current image. No changes made.");
  const db = await openDb();
  const latest = await request<StoredPiece>(db.transaction("pieces").objectStore("pieces").get(guard.id));
  if (!sameImage(latest,guard)) throw Error("Page changed. Verify again before replacing.");
  // Keep independent bytes before overwriting the image record. WebKit can
  // lose the previous file backing even when it was moved into history.
  // The audit measured the actual bytes, not the expected source digest.
  const original = await checkedBlob(latest.blob, originalHash, "Page changed. Verify again before replacing.");
  const revision = crypto.randomUUID();
  await changeImage(guard,row=>{
    if (row.blob.size !== original.size || row.blob.type !== original.type)
      throw Error("Page changed. Verify again before replacing.");
    const previous:SavedImage = {
      revision, width:row.width, height:row.height, mime:row.mime, bytes:row.bytes, sourceDigest:row.sourceDigest,
      // The archive's binary section forbids empty payloads. Retain the MIME type
      // so rolling back a zero-byte image still reproduces the exact original.
      ...(original.size ? {blob:original} : {emptyType:original.type}),
    };
    return {...row, blob, mime:type, width, height, bytes:blob.size,
      sourceDigest:digest, imageRevision:revision, imageHistory:[...(row.imageHistory ?? []),previous]};
  });
}

export async function undoImageReplacement(guard: ImageGuard) {
  guard = storedPlacement(guard);
  const db = await openDb();
  const latest = await request<StoredPiece>(db.transaction("pieces").objectStore("pieces").get(guard.id));
  if (!sameImage(latest,guard)) throw Error("Page changed. Verify again before editing.");
  const saved = latest.imageHistory?.at(-1);
  if (!saved) throw Error("No earlier image available.");
  // Undo may intentionally restore damaged bytes with a mismatched checksum.
  const original = saved.blob
    ? new Blob([await readPart(saved.blob)], { type: saved.blob.type })
    : new Blob([], { type: saved.emptyType });
  await changeImage(guard,row=>{
    const history = [...(row.imageHistory ?? [])];
    const previous = history.pop();
    if (!previous) throw Error("No earlier image available.");
    const {blob,emptyType,revision,bytes,width,height,mime,sourceDigest} = previous;
    if (revision !== row.imageRevision || revision !== saved.revision ||
        blob?.size !== saved.blob?.size || blob?.type !== saved.blob?.type ||
        emptyType !== saved.emptyType || sourceDigest !== saved.sourceDigest ||
        bytes !== saved.bytes || width !== saved.width || height !== saved.height || mime !== saved.mime)
      throw Error("Replacement history changed. Reload first.");
    const restored = {...row,bytes,width,height,mime,sourceDigest,blob:original};
    if (history.length) {
      restored.imageHistory=history;
      restored.imageRevision=history.at(-1)?.revision;
    } else {
      delete restored.imageHistory;
      delete restored.imageRevision;
    }
    if (previous.sourceDigest === undefined) delete restored.sourceDigest;
    return restored;
  });
}
