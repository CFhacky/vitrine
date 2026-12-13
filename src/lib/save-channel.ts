import type { NamedFile } from "./export-set.ts";

export const SAVE_CHANNEL = "vitrine-save";

export function isSaveReady(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const record = data as { channel?: unknown; type?: unknown };
  return record.channel === SAVE_CHANNEL && record.type === "ready";
}

function isSafeArchiveName(name: string): boolean {
  if (name.length === 0 || name.length > 180) return false;
  if (name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  const parts = name.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function readSaveFiles(data: unknown): { label: string; files: NamedFile[] } | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { channel?: unknown; type?: unknown; label?: unknown; files?: unknown };
  if (record.channel !== SAVE_CHANNEL || record.type !== "files") return null;
  if (typeof record.label !== "string" || !Array.isArray(record.files)) return null;
  const files: NamedFile[] = [];
  for (const file of record.files) {
    if (!file || typeof file !== "object") return null;
    const item = file as { name?: unknown; blob?: unknown };
    if (typeof item.name !== "string" || !isSafeArchiveName(item.name)) return null;
    if (!(item.blob instanceof Blob)) return null;
    files.push({ name: item.name, blob: item.blob });
  }
  return { label: record.label.slice(0, 80), files };
}
