// Real entry keeps the restore harness independent of Vite path separators.
export * from "../src/lib/restore-recovery";
export * from "../src/lib/import-journal";
export * from "../src/lib/cabinet-store";
export { decodeBackup, encodeBackup } from "../src/lib/backup";
export { captureWithPreferences } from "../src/lib/backup-snapshot";
export { backupKeys, validateBackupPreferences } from "../src/lib/backup-preferences";
export { buildLibrary } from "../src/lib/library";
export { readProgress } from "../src/lib/progress";
export { arcChapters, decodeSeriesRecords, editionIndex } from "../src/lib/series-metadata";
export { readVolumes, resolveVolume } from "../src/lib/studio";
export { readNotes } from "../src/lib/notebook";
