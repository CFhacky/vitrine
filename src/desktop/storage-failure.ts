// Only a lost source root blocks every job. A missing chapter or page
// can leave its own job pending while unrelated work continues.
export class SourceUnavailable extends Error {}
export function throwSourceUnavailable(): never {
  throw new SourceUnavailable("Source volume unavailable. Reconnect it and reopen the catalog.");
}

// These failures affect the whole scan or worker snapshot. Never forward
// filenames, SQLite diagnostics or OS error messages to the host UI.
export function storageFailure(error: unknown) {
  if (error instanceof SourceUnavailable) return "storage";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code !== "string") return;
  // SQLite reports SQLITE_FULL (13) via errcode, including quota errors.
  if (code === "ERR_SQLITE_ERROR" && (error as { errcode?: number }).errcode === 13)
    return "capacity";
  if (code.startsWith("ERR_SQLITE_")) return "catalog";
  if (code === "ENOSPC" || code === "EDQUOT") return "capacity";
  if (["EMFILE", "ENFILE", "EIO", "EROFS", "ENODEV"].includes(code)) return "storage";
}
