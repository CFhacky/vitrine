import { toast } from "sonner";
import { withImportAccess } from "./restore-recovery";
import { addExport, EXPORT_HISTORY_KEY, type ExportEntry } from "./export-history";
export const eventName = "vitrine-export-change";
export function changeExportHistory(write: (raw: string | null) => void) {
  return withImportAccess(async () => {
    await navigator.locks.request(EXPORT_HISTORY_KEY, () => {
      write(localStorage.getItem(EXPORT_HISTORY_KEY));
      window.dispatchEvent(new Event(eventName));
    });
  });
}

// Logging errors never change the result of an output operation.
export function recordExport(entry: Omit<ExportEntry, "time">) {
  const time = Date.now();
  void changeExportHistory((raw) =>
    localStorage.setItem(EXPORT_HISTORY_KEY, addExport(raw, { ...entry, time })),
  ).catch(() => toast.warning("Export history could not be updated. Check browser storage."));
}
