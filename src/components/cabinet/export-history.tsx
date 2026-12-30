import { dialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
  EXPORT_HISTORY_KEY,
  EXPORT_LIMIT,
  readExports,
  type ExportEntry,
} from "@/lib/export-history";
import { changeExportHistory, eventName } from "@/lib/record-export";
import { Button } from "./button";

function subscribe(update: () => void) {
  window.addEventListener(eventName, update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener(eventName, update);
    window.removeEventListener("storage", update);
  };
}
function snapshot() {
  try {
    return localStorage.getItem(EXPORT_HISTORY_KEY);
  } catch {
    return undefined;
  }
}

export function ExportHistory() {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button tone="quiet">Export history</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content {...dialogFocus} className="vs-window vs-sheet" onKeyDown={(e) => e.stopPropagation()}>
          <HistoryList />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function HistoryList() {
  const raw = useSyncExternalStore(subscribe, snapshot, () => null);
  let entries: ExportEntry[] | undefined;
  try {
    entries = raw === undefined ? undefined : readExports(raw);
  } catch {
    entries = undefined;
  }
  function clear() {
    if (!window.confirm("Clear the visible export history? Your files and volumes stay unchanged."))
      return;
    void changeExportHistory((current) => {
      if (current !== raw) throw Error("History changed.");
      localStorage.removeItem(EXPORT_HISTORY_KEY);
    }).catch(() => toast.error("Could not clear history. Check recent activity and retry."));
  }
  return (
    <>
      <Dialog.Title className="vt-heading">Export history</Dialog.Title>
      <Dialog.Description>
        The last {EXPORT_LIMIT} exports in this cabinet, including restored records. A download
        request does not confirm that the browser saved a file. Direct writes are recorded after
        closing the output.
      </Dialog.Description>
      {!entries ? (
        <p role="alert">History unavailable. Stored data was left in place.</p>
      ) : (
        !entries.length && <p>No exports recorded.</p>
      )}
      <ol className="vs-list grow" aria-label="Recent exports">
        {entries?.map((entry, i) => (
          <li className="border-b border-line py-2" key={i}>
            <strong>{entry.title}</strong> · {entry.format} ·{" "}
            {entry.outcome === "written" ? "Direct write completed" : "Download requested"}
            <p>
              {new Date(entry.time).toLocaleString()} · {entry.count}{" "}
              {entry.format === "PDF" ? "pages" : "files"}
            </p>
          </li>
        ))}
      </ol>
      <footer>
        <Button tone="quiet" disabled={!entries?.length} onClick={clear}>
          Clear history
        </Button>
        <span />
        <Dialog.Close asChild>
          <Button>Close history</Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
