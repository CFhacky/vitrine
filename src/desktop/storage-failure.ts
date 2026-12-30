// These failures affect the whole scan or worker snapshot. Never forward
// filenames, SQLite diagnostics or OS error messages to the host UI.
export function storageFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code !== "string") return;
  if (code.startsWith("ERR_SQLITE_")) return "catalog";
  if (code === "ENOSPC" || code === "EDQUOT") return "capacity";
  if (["EMFILE", "ENFILE", "EIO", "EROFS", "ENODEV"].includes(code)) return "storage";
}
