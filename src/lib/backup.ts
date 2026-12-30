import type { Piece, Shelf } from "./cabinet-store.ts";
import type { ImportArchive } from "./import-journal.ts";
export type CabinetCopy = {
 shelves: Shelf[]; pages: (Piece & {blob: Blob})[]; journal: ImportArchive;
 preferences: Record<string,string|null>;
};
async function sum(blob: Blob) {
 const bytes = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
 return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,"0")).join("");
}
// A length-prefixed, checksummed manifest followed by individual unmodified images.
export async function encodeBackup(data: CabinetCopy) {
 const parts: Blob[] = [];
 const json = JSON.stringify(data, (_, value) =>
 value instanceof Blob ? { imagePart: parts.push(value)-1 } : value);
 const images = [];
 for (const part of parts) images.push({size:part.size,type:part.type,hash:await sum(part)});
 const manifest = new Blob([JSON.stringify({format:"vitrine-1",images,json})]);
 if (manifest.size > 64*1024*1024) throw Error("Backup index exceeds 64 MiB.");
 const length = new Uint8Array(4);
 new DataView(length.buffer).setUint32(0,manifest.size);
 return new Blob([length,await sum(manifest),manifest,...parts],{type:"application/octet-stream"});
}
export async function decodeBackup(file: Blob): Promise<CabinetCopy> {
 const invalid = () => { throw Error("Invalid, damaged or unsupported Vitrine backup."); };
 if (file.size < 68) invalid();
 const len = new DataView(await file.slice(0,4).arrayBuffer()).getUint32(0);
 if (len > 64*1024*1024 || len + 68 > file.size) invalid();
 let offset = len+68;
 const index = file.slice(68, offset);
 if (await sum(index) !== await file.slice(4,68).text()) invalid();
 const {format,images,json} = JSON.parse(await index.text());
 if (format !== "vitrine-1" || !Array.isArray(images)) invalid();
 const blobs: Blob[] = [];
 for (const {size,type,hash} of images) {
   if (!Number.isSafeInteger(size) || size < 1 || size > file.size-offset) invalid();
   const part = file.slice(offset,offset+size,type);
   if (await sum(part) !== hash) invalid();
   blobs.push(part);
   offset += size;
 }
 if (offset !== file.size) invalid();
 const data: CabinetCopy = JSON.parse(json, (_,v) =>
   v && typeof v === "object" && Object.hasOwn(v,"imagePart") ? blobs[v.imagePart] ?? invalid() : v);
 const shelves = new Set(data.shelves.map(s => s.id));
 if (data.shelves.some(s => typeof s.id !== "string" || typeof s.name !== "string") ||
     shelves.size !== data.shelves.length || !shelves.has("unsorted") ||
     new Set(data.pages.map(p => p.id)).size !== data.pages.length ||
     data.pages.some(p => !(p.blob instanceof Blob) || !shelves.has(p.shelfId) ||
       typeof p.id !== "string" || typeof p.title !== "string" || !Array.isArray(p.tags)) ||
     !Array.isArray(data.journal.jobs) || data.journal.quarantine.some(p => !(p.input.blob instanceof Blob)) ||
     !data.preferences) invalid();
 return data;
}
