import { dialogFocus } from "./dialog-focus";
import { useModalFocus } from "./use-modal-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { Download, ExternalLink, X } from "lucide-react";
import { useEffect, useState, type ChangeEvent } from "react";
import { Button } from "@/components/cabinet/button";
import { formatBytes, formatWhen } from "@/lib/format";
import {
  pieceObjectUrl,
  removePiece,
  updatePiece,
  type Piece,
  type Shelf,
} from "@/lib/cabinet-store";
import { toast } from "sonner";

function extension(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/avif") return "avif";
  if (mime === "image/bmp") return "bmp";
  return "jpg";
}

function downloadName(piece: Piece): string {
  const base = piece.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return `${base || "picture"}.${extension(piece.mime)}`;
}

function parseTags(value: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of value.split(",")) {
    const tag = part.trim().slice(0, 24);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 12) break;
  }
  return tags;
}

async function save(piece: Piece, patch: Parameters<typeof updatePiece>[1]) {
  try {
    await updatePiece(piece.id, patch, piece);
    return true;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "Could not update that picture.");
    return false;
  }
}

// A focused field is not necessarily an edit. Keep the original value for
// conflict checks and leave other fields free to reflect a peer's changes.
function useDraft(piece: Piece | null, field: "title" | "artist" | "tags" | "notes") {
  const [draft, setDraft] = useState<{ source: Piece; value: string } | null>(null);
  useEffect(() => setDraft(null), [piece?.id]);
  const active = draft && draft.source.id === piece?.id ? draft : null;
  const text = (page: Piece) => (field === "tags" ? page.tags.join(", ") : page[field]);
  return {
    value: active?.value ?? (piece ? text(piece) : ""),
    onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) {
      if (piece) setDraft({ source: active?.source ?? piece, value: event.target.value });
    },
    async onBlur() {
      if (!active) return;
      const { source, value } = active;
      if (value !== text(source)) {
        const patch = field === "tags" ? { tags: parseTags(value) } : { [field]: value };
        if (!(await save(source, patch))) return;
      }
      setDraft((latest) => (latest === active ? null : latest));
    },
  };
}

export function Inspector({
  piece,
  shelves,
  onClose,
  onPrev,
  onNext,
}: {
  piece: Piece | null;
  shelves: Shelf[];
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const focus = useModalFocus();
  const title = useDraft(piece, "title");
  const artist = useDraft(piece, "artist");
  const tags = useDraft(piece, "tags");
  const notes = useDraft(piece, "notes");
  const [confirming, setConfirming] = useState(false);
  useEffect(() => setConfirming(false), [piece?.id]);

  const preview = piece ? pieceObjectUrl(piece.id) : null;

  return (
    <Dialog.Root open={piece !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/80" />
        <Dialog.Content {...dialogFocus} {...focus} className="fixed inset-0 z-50 flex flex-col overflow-y-auto bg-surface text-fg md:inset-6 md:m-auto md:h-fit md:max-h-stage md:max-w-5xl md:rounded-lg md:border md:border-line">
          <Dialog.Title className="sr-only">{piece?.title || "Picture"}</Dialog.Title>
          <Dialog.Description className="sr-only">
            Edit the title, shelf, tags, and notes for this picture.
          </Dialog.Description>
          {piece ? (
            <div className="grid grid-cols-1 wrap-anywhere md:grid-cols-2">
              <div className="flex items-center justify-center bg-bg p-4 md:p-6">
                {preview ? (
                  <img
                    src={preview}
                    alt={piece.title}
                    className="max-h-96 w-full object-contain md:max-h-stage"
                  />
                ) : null}
              </div>
              <div className="flex min-w-0 flex-col gap-4 p-4 md:p-6">
                <div className="flex items-start justify-between gap-3">
                  <p className="font-display text-2xl leading-tight">{title.value || "Untitled"}</p>
                  <Dialog.Close className="inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-line text-fg hover:border-brass" aria-label="Close">
                    <X className="size-4" />
                  </Dialog.Close>
                </div>
                <label className="flex flex-col gap-1 text-sm text-muted">
                  Title
                  <input
                    {...title}
                    className="h-11 rounded-md border border-muted bg-bg px-3 text-base tracking-normal text-fg normal-case"
                  />
                </label>
                <label className="flex flex-col gap-1 text-sm text-muted">
                  Artist
                  <input
                    {...artist}
                    className="h-11 rounded-md border border-muted bg-bg px-3 text-base tracking-normal text-fg normal-case"
                  />
                </label>
                <label className="flex flex-col gap-1 text-sm text-muted">
                  Shelf
                  <select
                    value={piece.shelfId}
                    onChange={(event) => void save(piece, { shelfId: event.target.value })}
                    className="h-11 rounded-md border border-muted bg-bg px-3 text-base tracking-normal text-fg normal-case"
                  >
                    {shelves.map((shelf) => (
                      <option key={shelf.id} value={shelf.id}>
                        {shelf.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-sm text-muted">
                  Tags
                  <input
                    {...tags}
                    placeholder="study, night, reference"
                    className="h-11 rounded-md border border-muted bg-bg px-3 text-base tracking-normal text-fg normal-case placeholder:text-muted"
                  />
                </label>
                <label className="flex flex-col gap-1 text-sm text-muted">
                  Notes
                  <textarea
                    {...notes}
                    rows={4}
                    className="rounded-md border border-muted bg-bg px-3 py-2 text-base tracking-normal text-fg normal-case"
                  />
                </label>
                <p className="text-sm text-muted">
                  <span className="tabular-nums">{formatWhen(piece.savedAt)}</span>
                  {piece.width > 0 ? <span className="tabular-nums"> · {piece.width}×{piece.height}</span> : null}
                  <span className="tabular-nums"> · {formatBytes(piece.bytes)}</span>
                  {piece.host ? <span> · {piece.host}</span> : null}
                </p>
                {piece.sourcePage ? (
                  <a
                    href={piece.sourcePage}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 text-sm text-brass break-all"
                  >
                    <ExternalLink className="size-4 shrink-0" />
                    Source
                  </a>
                ) : (
                  <p className="text-sm text-muted">Added from this device.</p>
                )}
                <div className="mt-auto flex flex-wrap gap-2 [&_button]:max-w-full [&_a]:max-w-full">
                  {onPrev ? <Button tone="quiet" onClick={onPrev}>Previous</Button> : null}
                  {onNext ? <Button tone="quiet" onClick={onNext}>Next</Button> : null}
                  {preview ? (
                    <a
                      href={preview}
                      download={downloadName(piece)}
                      className="inline-flex h-11 items-center justify-center gap-2 rounded-md border border-line bg-surface px-4 text-sm font-medium text-fg hover:border-brass"
                    >
                      <Download className="size-4" />
                      Download
                    </a>
                  ) : null}
                  {confirming ? (
                    <Button
                      tone="danger"
                      onClick={() => {
                        void removePiece(piece.id).then(onClose);
                      }}
                    >
                      Remove picture
                    </Button>
                  ) : (
                    <Button tone="quiet" onClick={() => setConfirming(true)}>
                      Remove
                    </Button>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
