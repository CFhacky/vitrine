import * as Dialog from "@radix-ui/react-dialog";
import { Loader2, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/cabinet/button";

export type PdfMode = "combined" | "per-chapter" | "chunk-10";
export type PdfQuality = "original" | "balanced" | "compact";

export function PdfExportDialog({
  open,
  chapterCount,
  pageCount,
  busy,
  onClose,
  onExport,
}: {
  open: boolean;
  chapterCount: number;
  pageCount: number;
  busy: boolean;
  onClose: () => void;
  onExport: (mode: PdfMode, quality: PdfQuality) => void;
}) {
  const [mode, setMode] = useState<PdfMode>("combined");
  const [quality, setQuality] = useState<PdfQuality>("original");

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/80" />
        <Dialog.Content className="fixed inset-x-4 top-1/2 z-50 mx-auto max-w-md -translate-y-1/2 rounded-lg border border-line bg-surface p-6 text-fg shadow-xl">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="font-display text-lg font-semibold">Export PDF</Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close PDF dialog"
                disabled={busy}
                className="text-muted hover:text-fg disabled:opacity-40"
              >
                <X className="size-4" />
              </button>
            </Dialog.Close>
          </div>

          <p className="mb-4 text-sm text-muted tabular-nums">
            {chapterCount} chapter{chapterCount === 1 ? "" : "s"} · {pageCount} pages selected
          </p>

          <fieldset className="mb-4 flex flex-col gap-2">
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

          <fieldset className="mb-5 flex flex-col gap-2">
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

          <div className="flex justify-end gap-2">
            <Button tone="quiet" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={busy || chapterCount === 0} onClick={() => onExport(mode, quality)}>
              {busy ? <Loader2 className="size-4 motion-safe:animate-spin" /> : null}
              {busy ? "Generating…" : "Export PDF"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
