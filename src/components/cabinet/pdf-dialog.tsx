import { useModalFocus } from "./use-modal-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { Loader2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/cabinet/button";

export type PdfMode = "combined" | "per-chapter" | "chunk-10";
export type PdfQuality = "original" | "balanced" | "compact";

export type PdfProgress = {
  done: number;
  total: number;
  cancel?: () => void;
  stopping?: boolean;
  ready?: { fileName: string; choose: () => void };
};

function revealButton({ target }: { target: EventTarget }) {
  if (target instanceof HTMLButtonElement && target.matches(":focus-visible"))
    target.scrollIntoView({ block: "nearest" });
}

// A long filename or message can move the focused control outside the
// scrollable area after rotation, without generating another focus event.
function watchDialog(node: HTMLDivElement | null) {
  if (!node) return;
  const observer = new ResizeObserver(() => {
    const target = document.activeElement;
    if (!target || !node.contains(target)) return;
    if (target.matches('[role="alert"]')) target.scrollIntoView({ block: "start" });
    else revealButton({ target });
  });
  observer.observe(node);
  return () => observer.disconnect();
}

export function PdfExportDialog({
  open,
  chapterCount,
  pageCount,
  busy,
  canStream,
  progress,
  error,
  onClose,
  onExport,
}: {
  open: boolean;
  chapterCount: number;
  pageCount: number;
  busy: boolean;
  canStream: boolean;
  progress?: PdfProgress;
  error?: string;
  onClose: () => void;
  onExport: (mode: PdfMode, quality: PdfQuality, stream?: boolean) => void;
}) {
  // A resize during export can move the library button out of view.
  const handoffFocus = useModalFocus({ preventScroll: false });
  const streamed = useRef(false);
  const failure = useRef<HTMLParagraphElement>(null);
  const origin = useRef<"studio" | "selection" | null>(null);
  useLayoutEffect(() => {
    if (progress) {
      origin.current = open ? "selection" : "studio";
      return;
    }
    if (origin.current === "studio")
      document.querySelector<HTMLButtonElement>('button[aria-label="Studio"]')?.focus();
    else if (open && error) {
      // At 200% text the message can be taller than the dialog.
      failure.current?.focus({ preventScroll: true });
      failure.current?.scrollIntoView({ block: "start" });
    } else if (origin.current === "selection" && open)
      document.querySelector<HTMLButtonElement>(streamed.current ? "[data-pdf-stream]" : "[data-pdf-submit]")?.focus();
    origin.current = null;
  }, [progress, open, error]);
  const [mode, setMode] = useState<PdfMode>("combined");
  const [quality, setQuality] = useState<PdfQuality>("original");

  if (progress) return (
    <Dialog.Root open onOpenChange={next=>{if (!next) progress.cancel?.();}}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/80" />
        <Dialog.Content
          ref={watchDialog}
          onFocusCapture={revealButton}
          className="vs-window scroll-py-1"
          style={{ width: "min(94vw,26rem)", height: "fit-content", maxHeight: "94dvh" }}
        >
          <Dialog.Title className="vt-heading">
            {progress.ready ? (progress.done ? "PDF ready" : "Choose ZIP64 destination") : "Preparing PDF"}
          </Dialog.Title>
          <Dialog.Description role="status">
            {progress.ready ? <span className="break-all">{progress.ready.fileName} · {progress.total} pages</span> :
              progress.stopping ? "Cancelling after this operation…" :
              progress.cancel ? progress.done + " of " + progress.total + " pages prepared" :
              "Saving PDF…"}
          </Dialog.Description>
          <progress aria-label="PDF pages prepared" value={progress.done} max={progress.total} className="w-full" />
          {progress.ready && (
            <Button className="h-auto shrink-0 py-2" autoFocus onClick={progress.ready.choose}>Choose where to save</Button>
          )}
          <Button className="h-auto shrink-0 py-2" tone={progress.ready ? "quiet" : "primary"} disabled={!progress.cancel} onClick={progress.cancel}>Cancel PDF export</Button>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/80" />
        <Dialog.Content
          {...handoffFocus}
          ref={watchDialog}
          onFocusCapture={revealButton}
          className="fixed inset-x-[min(1rem,16px)] top-1/2 z-50 mx-auto max-h-[90dvh] overflow-auto scroll-py-1 max-w-md -translate-y-1/2 rounded-lg border border-line bg-surface p-[min(1.5rem,24px)] text-fg shadow-xl wrap-anywhere">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="font-display text-lg font-semibold">Export PDF</Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close PDF dialog"
                disabled={busy}
                className="grid size-11 shrink-0 place-items-center text-muted hover:text-fg disabled:opacity-40"
              >
                <X className="size-4" />
              </button>
            </Dialog.Close>
          </div>

          <Dialog.Description className="mb-4 text-sm text-muted tabular-nums">
            {chapterCount} chapter{chapterCount === 1 ? "" : "s"} · {pageCount} pages selected
          </Dialog.Description>

          <fieldset className="mb-4 flex min-w-0 flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">Layout</legend>
            {(
              [
                ["combined", "One combined PDF"],
                ["per-chapter", "One PDF per chapter (ZIP)"],
                ["chunk-10", "Split every 10 chapters (ZIP)"],
              ] as const
            ).map(([value, label]) => (
              <label
                key={value}
                className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm ${
                  mode === value ? "border-brass bg-raised" : "border-line bg-surface"
                }`}
              >
                <input
                  type="radio"
                  name="pdf-mode"
                  checked={mode === value}
                  onChange={() => setMode(value)}
                />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>

          <fieldset className="mb-5 flex min-w-0 flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">Image size</legend>
            {(
              [
                ["original", "Original resolution"],
                ["balanced", "Balanced (max 1600px wide)"],
                ["compact", "Compact (max 1200px wide)"],
              ] as const
            ).map(([value, label]) => (
              <label
                key={value}
                className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm ${
                  quality === value ? "border-brass bg-raised" : "border-line bg-surface"
                }`}
              >
                <input
                  type="radio"
                  name="pdf-quality"
                  checked={quality === value}
                  onChange={() => setQuality(value)}
                />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>

          {error && (
            <p
              ref={failure}
              role="alert"
              tabIndex={-1}
              className="mb-4 scroll-m-2 rounded-md border border-danger p-3 text-sm text-danger"
            >
              {error}
            </p>
          )}
          {mode !== "combined" && canStream && (
            <div className="mb-4 space-y-2">
              <Button
                tone="quiet"
                disabled={busy || chapterCount === 0}
                aria-describedby="pdf-stream-help"
                data-pdf-stream=""
                className="h-auto py-2"
                onClick={() => {
                  streamed.current = true;
                  onExport(mode, quality, true);
                }}
              >
                Stream PDF ZIP64
              </Button>
              <p id="pdf-stream-help" className="text-sm text-muted">
                Choose a file first and write one PDF at a time. Check that your archive reader supports ZIP64.
                Export PDF below downloads a classic ZIP.
              </p>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button tone="quiet" className="h-auto min-h-11 py-2" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button className="h-auto min-h-11 py-2" disabled={busy || chapterCount === 0} data-pdf-submit="" onClick={() => { streamed.current = false; onExport(mode, quality); }}>
              {busy ? <Loader2 className="size-4 motion-safe:animate-spin" /> : null}
              {busy ? "Generating…" : "Export PDF"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
