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
  originals?: StoredPiece[];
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

function publish(next: Snapshot) {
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
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine", 1);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains("shelves")) {
          database.createObjectStore("shelves", { keyPath: "id" });
        }
        if (!database.objectStoreNames.contains("pieces")) {
          database.createObjectStore("pieces", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        databasePromise = null;
        reject(req.error ?? new Error("This browser cannot store the cabinet."));
      };
    });
  }
  return databasePromise;
}

function knownShelf(id: string, shelves: Shelf[]): string {
  return shelves.some((shelf) => shelf.id === id) ? id : UNSORTED_ID;
}

async function load() {
  const database = await openDb();
  let shelves = await request<Shelf[]>(database.transaction("shelves").objectStore("shelves").getAll());
  if (!shelves.some((shelf) => shelf.id === UNSORTED_ID)) {
    const unsorted: Shelf = { id: UNSORTED_ID, name: "Unsorted", createdAt: 0 };
    const tx = database.transaction("shelves", "readwrite");
    tx.objectStore("shelves").put(unsorted);
    await transactionDone(tx);
    shelves = [unsorted, ...shelves];
  }
  const stored = await request<StoredPiece[]>(database.transaction("pieces").objectStore("pieces").getAll());
  const pieces: Piece[] = [];
  blobs.clear();
  for (const row of stored) {
    if (!row?.id || !(row.blob instanceof Blob)) continue;
    const { blob, ...piece } = row;
    const next = {
      ...piece,
      shelfId: knownShelf(piece.shelfId, shelves),
      tags: piece.tags ?? [],
      order: typeof piece.order === "number" && Number.isFinite(piece.order) ? piece.order : 0,
    };
    blobs.set(next.id, blob);
    pieces.push(next);
  }
  const sequenced = sequencePieces(pieces);
  publish({ ready: true, error: null, shelves, pieces: sequenced.pieces });
  if (sequenced.changed) {
    const databaseWrite = await openDb();
    const tx = databaseWrite.transaction("pieces", "readwrite");
    for (const piece of sequenced.pieces) {
      const blob = blobs.get(piece.id);
      if (!blob) continue;
      tx.objectStore("pieces").put({ ...piece, blob });
    }
    await transactionDone(tx);
  }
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

export async function ensureShelf(name: string): Promise<Shelf> {
  if (bootPromise) await bootPromise;
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 40) || "Series";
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
  const database = await openDb();
  const moving = snapshot.pieces.filter((piece) => piece.shelfId === id);
  const tx = database.transaction(["shelves", "pieces"], "readwrite");
  tx.objectStore("shelves").delete(id);
  for (const piece of moving) {
    const blob = blobs.get(piece.id);
    if (!blob) continue;
    tx.objectStore("pieces").put({ ...piece, shelfId: UNSORTED_ID, blob });
  }
  await transactionDone(tx);
  publish({
    ...snapshot,
    shelves: snapshot.shelves.filter((shelf) => shelf.id !== id),
    pieces: snapshot.pieces.map((piece) => (piece.shelfId === id ? { ...piece, shelfId: UNSORTED_ID } : piece)),
  });
}

export type PieceInput = Omit<Piece, "id" | "savedAt" | "bytes" | "order"> & {
  blob: Blob;
  order?: number;
};

export async function addPiecesBatch(inputs: PieceInput[], replacedIds: string[] = []): Promise<Piece[]> {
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
    const shelfId = knownShelf(input.shelfId, snapshot.shelves);
    if (input.imageUrl) {
      const key = `${shelfId}\n${input.sourcePage}\n${input.imageUrl}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
    }
    const piece: Piece = {
      id: crypto.randomUUID(),
      shelfId,
      sourceDigest: input.sourceDigest,
      originals: input.originals,
      title: input.title.trim().slice(0, 140) || "Untitled",
      artist: input.artist.trim().slice(0, 120),
      notes: input.notes.trim().slice(0, 2000),
      tags: input.tags,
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
  const database = await openDb();
  const tx = database.transaction("pieces", "readwrite");
  const store = tx.objectStore("pieces");
  for (const id of replaced) store.delete(id);
  for (const row of created) store.put({ ...row.piece, blob: row.blob });
  try {
    await transactionDone(tx);
  } catch (error) {
    throw explain(error);
  }
  for (const id of replaced) releaseBlob(id);
  for (const row of created) blobs.set(row.piece.id, row.blob);
  const added = created.map((row) => row.piece);
  publish({ ...snapshot, pieces: [...added, ...snapshot.pieces.filter(p => !replaced.has(p.id))] });
  void navigator.storage?.persist?.();
  return added;
}

export async function addPiece(input: PieceInput): Promise<Piece> {
  const [piece] = await addPiecesBatch([input]);
  if (!piece) throw new Error("The picture was already saved.");
  return piece;
}

export async function updatePiece(
  id: string,
  patch: Partial<Pick<Piece, "shelfId" | "title" | "artist" | "notes" | "tags">>,
) {
  const current = snapshot.pieces.find((piece) => piece.id === id);
  const blob = blobs.get(id);
  if (!current || !blob) return;
  const next: Piece = {
    ...current,
    ...patch,
    title: (patch.title ?? current.title).trim().slice(0, 140) || "Untitled",
    artist: (patch.artist ?? current.artist).trim().slice(0, 120),
    notes: (patch.notes ?? current.notes).trim().slice(0, 2000),
    shelfId: knownShelf(patch.shelfId ?? current.shelfId, snapshot.shelves),
    tags: (patch.tags ?? current.tags).map((tag) => tag.trim().slice(0, 24)).filter(Boolean).slice(0, 12),
  };
  const database = await openDb();
  const tx = database.transaction("pieces", "readwrite");
  tx.objectStore("pieces").put({ ...next, blob });
  await transactionDone(tx);
  publish({
    ...snapshot,
    pieces: snapshot.pieces.map((piece) => (piece.id === id ? next : piece)),
  });
}

export async function movePieces(ids: string[], shelfId: string) {
  const target = knownShelf(shelfId, snapshot.shelves);
  const idSet = new Set(ids);
  const database = await openDb();
  const tx = database.transaction("pieces", "readwrite");
  const store = tx.objectStore("pieces");
  for (const piece of snapshot.pieces) {
    if (!idSet.has(piece.id)) continue;
    const blob = blobs.get(piece.id);
    if (!blob) continue;
    store.put({ ...piece, shelfId: target, blob });
  }
  try {
    await transactionDone(tx);
  } catch (error) {
    throw explain(error);
  }
  publish({
    ...snapshot,
    pieces: snapshot.pieces.map((piece) => (idSet.has(piece.id) ? { ...piece, shelfId: target } : piece)),
  });
}

export async function tagPieces(ids: string[], tag: string) {
  const clean = tag.trim().slice(0, 24);
  if (!clean) throw new Error("Name the tag first.");
  const key = clean.toLowerCase();
  const idSet = new Set(ids);
  const nextPieces = snapshot.pieces.map((piece) => {
    if (!idSet.has(piece.id)) return piece;
    if (piece.tags.some((item) => item.toLowerCase() === key)) return piece;
    return { ...piece, tags: [...piece.tags, clean].slice(0, 12) };
  });
  const database = await openDb();
  const tx = database.transaction("pieces", "readwrite");
  const store = tx.objectStore("pieces");
  for (const piece of nextPieces) {
    if (!idSet.has(piece.id)) continue;
    const prev = snapshot.pieces.find((item) => item.id === piece.id);
    if (!prev || prev === piece) continue;
    const blob = blobs.get(piece.id);
    if (!blob) continue;
    store.put({ ...piece, blob });
  }
  try {
    await transactionDone(tx);
  } catch (error) {
    throw explain(error);
  }
  publish({ ...snapshot, pieces: nextPieces });
}

export async function restorePieces(rows: { piece: Piece; blob: Blob }[], removeIds: string[] = []): Promise<void> {
  if (rows.length === 0) return;
  const database = await openDb();
  const tx = database.transaction("pieces", "readwrite");
  const replaced = new Set(removeIds);
  for (const id of replaced) tx.objectStore("pieces").delete(id);
  for (const row of rows) {
    tx.objectStore("pieces").put({ ...row.piece, blob: row.blob });
  }
  try {
    await transactionDone(tx);
  } catch (error) {
    throw explain(error);
  }
  for (const id of replaced) releaseBlob(id);
  for (const row of rows) blobs.set(row.piece.id, row.blob);
  const have = new Set(snapshot.pieces.map((piece) => piece.id));
  const added = rows.map((row) => row.piece).filter((piece) => !have.has(piece.id));
  publish({ ...snapshot, pieces: [...added, ...snapshot.pieces.filter(p => !replaced.has(p.id))] });
}


export async function clearAllPieces(): Promise<void> {
  const database = await openDb();
  const tx = database.transaction(["pieces", "shelves"], "readwrite");
  tx.objectStore("pieces").clear();
  const shelfStore = tx.objectStore("shelves");
  for (const shelf of snapshot.shelves) {
    if (shelf.id !== UNSORTED_ID) shelfStore.delete(shelf.id);
  }
  await transactionDone(tx);
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
  blobs.clear();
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
  const tx = database.transaction("pieces", "readwrite");
  const store = tx.objectStore("pieces");
  for (const id of idSet) store.delete(id);
  await transactionDone(tx);
  for (const id of idSet) {
    const url = objectUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    objectUrls.delete(id);
    blobs.delete(id);
  }
  publish({ ...snapshot, pieces: snapshot.pieces.filter((piece) => !idSet.has(piece.id)) });
}

export async function removePiece(id: string) {
  await removePieces([id]);
}


function releaseBlob(id: string) {
  const url = objectUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  objectUrls.delete(id);
  blobs.delete(id);
}

export async function restoreEmptyCabinet(shelves: Shelf[], pages: StoredPiece[]) {
  const db = await openDb();
  const tx = db.transaction(["pieces", "shelves"], "readwrite");
  const done = transactionDone(tx);
  const store = tx.objectStore("pieces");
  const count = store.count();
  count.onsuccess = () => {
    if (count.result) return tx.abort();
    for (const shelf of shelves) tx.objectStore("shelves").put(shelf);
    for (const page of pages) store.add(page);
  };
  await done;
  await load();
}
