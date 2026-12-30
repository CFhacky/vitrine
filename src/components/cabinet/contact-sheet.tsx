import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, ArrowRight, RotateCcw, RotateCw, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import type { Chapter } from "@/lib/library";
import { rotatePage, type Crop, type Rotation } from "@/lib/page-rotation";
import { movePage, orderPages, type StudioChapter } from "@/lib/studio";
import { CropEditor, CropImage } from "./crop-editor";
import { Button } from "./button";

const PER_SHEET = 24;

type Props = {
  source: Chapter;
  chapter: StudioChapter | null;
  apply: (ids: string[], rotations: Map<string, Rotation>, crops: Map<string, Crop>) => void;
};

export function ContactSheet(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger className="vs-pages" aria-label={"Arrange pages in " + props.source.label}>
        Pages
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content className="vs-window vs-sheet" onKeyDown={(e) => e.stopPropagation()}>
          <PageEditor {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// Keep edit history local to this dialog. Escape, Cancel and outside clicks
// discard the draft. Apply changes only this volume's references.
function PageEditor({ source, chapter, apply }: Props) {
  const [ids, setIds] = useState(() => (chapter ?? source).pieces.map((p) => p.id));
  const [selected, setSelected] = useState(ids[0]);
  const [rotations, setRotations] = useState(() => new Map(chapter?.rotations));
  const [crops, setCrops] = useState(() => new Map(chapter?.crops));
  const [history, setHistory] = useState<
    { ids: string[]; rotations: Map<string, Rotation>; crops: Map<string, Crop> }[]
  >([]);
  const [target, setTarget] = useState("");
  const index = ids.indexOf(selected);
  const start = Math.floor(index / PER_SHEET) * PER_SHEET;
  const end = Math.min(start + PER_SHEET, ids.length);
  const destination = Number(target) - 1;
  const valid = Number.isInteger(destination) && destination >= 0 && destination < ids.length;
  const original = new Map(source.pieces.map((piece, i) => [piece.id, i + 1]));
  const current = orderPages(source, ids, undefined, crops.size ? [...crops] : undefined);
  const page = source.pieces.find((piece) => piece.id === selected);
  const changed = ids.some((id, i) => original.get(id) !== i + 1);

  const selectedButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selectedButton.current?.scrollIntoView({ block: "nearest" });
  }, [index]);

  function select(id: string) {
    setSelected(id);
    setTarget("");
  }
  function edit(next: string[], turns = rotations, trims = crops) {
    if (next === ids && turns === rotations && trims === crops) return;
    setHistory([...history.slice(-19), { ids, rotations, crops }]);
    setCrops(trims);
    setRotations(turns);
    setIds(next);
    setTarget("");
  }

  return (
    <>
      <div>
        <Dialog.Title className="vt-heading">{source.label} · Contact sheet</Dialog.Title>
        <Dialog.Description>
          Crop, rotate or move a page. Edited pages export as still PNGs in archives. Originals stay
          unchanged. Apply, then save the volume.
        </Dialog.Description>
      </div>
      {!current ? (
        <p role="alert">Pages changed while editing. Cancel and reopen this sheet.</p>
      ) : (
        !chapter && (
          <p role="alert">
            Pages changed. Applying this new order replaces previous crops and rotations for the
            chapter. Cancel to keep them.
          </p>
        )
      )}
      <div className="vs-line">
        <button
          disabled={!start}
          aria-label="Previous sheet"
          onClick={() => select(ids[start - PER_SHEET])}
        >
          <ArrowLeft size={18} />
        </button>
        <span>
          Pages {start + 1}–{end} of {ids.length}
        </span>
        <button
          disabled={end === ids.length}
          aria-label="Next sheet"
          onClick={() => select(ids[end])}
        >
          <ArrowRight size={18} />
        </button>
      </div>
      <div className="vs-grid" role="group" aria-label="Chapter pages" key={start}>
        {ids.slice(start, end).map((id, i) => {
          const url = pieceObjectUrl(id);
          const angle = rotations.get(id) ?? 0;
          const crop = crops.get(id);
          return (
            <button
              key={id}
              ref={id === selected ? selectedButton : undefined}
              aria-pressed={id === selected}
              aria-label={
                "Page " +
                (start + i + 1) +
                ", original " +
                original.get(id) +
                (angle ? ", rotated " + angle + " degrees" : "") +
                (crop ? ", cropped" : "")
              }
              onClick={() => select(id)}
            >
              {url && crop ? (
                <svg
                  className="vs-cropped"
                  aria-hidden="true"
                  viewBox={[
                    crop.left,
                    crop.top,
                    crop.width - crop.left - crop.right,
                    crop.height - crop.top - crop.bottom,
                  ].join(" ")}
                  style={{
                    transform: "rotate(" + angle + "deg) scale(" + (angle % 180 ? 0.75 : 1) + ")",
                  }}
                >
                  <CropImage crop={crop} url={url} />
                </svg>
              ) : url ? (
                <img
                  src={url}
                  alt=""
                  loading="lazy"
                  style={{
                    transform: "rotate(" + angle + "deg) scale(" + (angle % 180 ? 0.75 : 1) + ")",
                  }}
                />
              ) : (
                <span>Unavailable</span>
              )}
              <strong>{start + i + 1}</strong>
              <small>Original {original.get(id)}</small>
            </button>
          );
        })}
      </div>
      <p role="status">
        Original {original.get(selected)} is at page {index + 1} of {ids.length}. Rotation{" "}
        {rotations.get(selected) ?? 0}°.
      </p>
      <form
        className="vs-tools"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) edit(movePage(ids, index, destination));
        }}
      >
        <Button
          type="button"
          tone="quiet"
          disabled={!index}
          onClick={() => edit(movePage(ids, index, index - 1))}
        >
          Earlier
        </Button>
        <Button
          type="button"
          tone="quiet"
          disabled={index === ids.length - 1}
          onClick={() => edit(movePage(ids, index, index + 1))}
        >
          Later
        </Button>
        <Button
          tone="quiet"
          aria-label="Rotate left"
          onClick={() => edit(ids, rotatePage(rotations, selected, -90))}
        >
          <RotateCcw size={18} />
        </Button>
        <Button
          tone="quiet"
          aria-label="Rotate right"
          onClick={() => edit(ids, rotatePage(rotations, selected, 90))}
        >
          <RotateCw size={18} />
        </Button>
        {page && (
          <CropEditor
            page={page}
            crop={crops.get(selected)}
            onApply={(crop) => {
              const next = new Map(crops);
              if (crop) next.set(selected, crop);
              else next.delete(selected);
              edit(ids, rotations, next);
            }}
          />
        )}
        <label>
          Position{" "}
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={ids.length}
            value={target}
            placeholder={String(index + 1)}
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
        <Button type="submit" tone="quiet" disabled={!valid || index === destination}>
          Move
        </Button>
      </form>
      <footer>
        <Button
          tone="quiet"
          disabled={!history.length}
          onClick={() => {
            setIds(history[history.length - 1].ids);
            setRotations(history[history.length - 1].rotations);
            setCrops(history[history.length - 1].crops);
            setHistory(history.slice(0, -1));
            setTarget("");
          }}
        >
          <Undo2 size={16} /> Undo
        </Button>
        <Button
          tone="quiet"
          disabled={!changed || !current}
          onClick={() => edit(source.pieces.map((p) => p.id))}
        >
          Library order
        </Button>
        <span />
        <Dialog.Close asChild>
          <Button tone="quiet">Cancel</Button>
        </Dialog.Close>
        <Dialog.Close asChild>
          <Button disabled={!current} onClick={() => apply(ids, rotations, crops)}>
            Apply order
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
