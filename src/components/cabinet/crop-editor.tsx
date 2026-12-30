import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import type { LibraryPiece } from "@/lib/library";
import { outputSize, validCrop, type Crop } from "@/lib/page-rotation";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import { Button } from "./button";

type Props = {
  page: LibraryPiece;
  crop?: Crop;
  onApply: (crop?: Crop) => void;
};

export function CropEditor(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button tone="quiet" disabled={!props.page.width || !props.page.height}>
          Crop
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/60" />
        <Dialog.Content onFocusCapture={revealDialogFocus}
          className="vs-window vs-crop"
          onKeyDown={(event) => event.stopPropagation()}
        >
          <CropDraft {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const edges = ["Top", "Right", "Bottom", "Left"] as const;
const blank = { Top: "0", Right: "0", Bottom: "0", Left: "0" };

function CropDraft({ page, crop, onApply }: Props) {
  const [draft, setDraft] = useState(
    crop
      ? {
          Top: String(crop.top),
          Right: String(crop.right),
          Bottom: String(crop.bottom),
          Left: String(crop.left),
        }
      : blank,
  );
  const next = {
    width: page.width,
    height: page.height,
    top: Number(draft.Top),
    right: Number(draft.Right),
    bottom: Number(draft.Bottom),
    left: Number(draft.Left),
  };
  const valid = edges.every((edge) => /^\d+$/.test(draft[edge])) && validCrop(next);
  const url = pieceObjectUrl(page.id);
  const modified = !!(next.top || next.bottom || next.left || next.right);
  const size = valid && outputSize(page, undefined, next);
  return (
    <>
      <Dialog.Title className="vt-heading">Crop page</Dialog.Title>
      <Dialog.Description>
        Trim pixels from the original {page.width} × {page.height} image before rotation. The
        preview shows the area kept for export.
      </Dialog.Description>
      <div className="vs-crop-preview">
        {size && url && (
          <svg
            role="img"
            aria-label="Cropped area"
            viewBox={[next.left, next.top, size.width, size.height].join(" ")}
          >
            <CropImage crop={next} url={url} />
          </svg>
        )}
      </div>
      {!url ? (
        <p role="alert">Preview unavailable.</p>
      ) : !size ? (
        <p role="alert">Use whole, nonnegative margins and keep at least one pixel on each axis.</p>
      ) : (
        <p role="status">
          {size.width} × {size.height} pixels before rotation.
        </p>
      )}
      <div className="vs-fields vs-edges">
        {edges.map((edge) => (
          <label key={edge}>
            {edge} trim (px)
            <input
              type="number"
              min="0"
              step="1"
              inputMode="numeric"
              value={draft[edge]}
              onChange={(event) => setDraft({ ...draft, [edge]: event.target.value })}
            />
          </label>
        ))}
      </div>
      <footer>
        <Button tone="quiet" onClick={() => setDraft(blank)}>
          Reset crop
        </Button>
        <span />
        <Dialog.Close asChild>
          <Button tone="quiet">Cancel crop</Button>
        </Dialog.Close>
        <Dialog.Close asChild>
          <Button disabled={!valid || !url} onClick={() => onApply(modified ? next : undefined)}>
            Use crop
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}

// The parent viewBox may letterbox. Clip the image at the crop itself
// so the cut margins cannot leak into this unused space.
export function CropImage({ crop, url }: { crop: Crop; url: string }) {
  return (
    <svg
      x={crop.left}
      y={crop.top}
      width={crop.width - crop.left - crop.right}
      height={crop.height - crop.top - crop.bottom}
      overflow="hidden"
    >
      <image href={url} x={-crop.left} y={-crop.top} width={crop.width} height={crop.height} />
    </svg>
  );
}
