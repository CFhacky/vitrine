import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, ArrowRight, RotateCcw, RotateCw, Undo2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import type { Chapter } from "@/lib/library";
import { validSpreads, type Spread } from "@/lib/volume-spreads";
import { rotatePage, type Crop, type Rotation } from "@/lib/page-rotation";
import { placePages, placementLibrary, type Placement } from "@/lib/volume-placements";
import { PlacePage } from "./place-page";
import { borrowedPages, movePage, orderPages, type StudioChapter, type Volume } from "@/lib/studio";
import { CropEditor, CropImage } from "./crop-editor";
import { Button } from "./button";

const PER_SHEET = 24;

type Props = {
  source: Chapter;
  chapter: StudioChapter | null;
  available: Chapter[];
  project: Volume;
  apply: (
    ids: string[],
    rotations: Map<string, Rotation>,
    crops: Map<string, Crop>,
    pairs: Spread[],
    placements: Placement[],
    library: ReturnType<typeof placementLibrary>,
  ) => void;
};

export function ContactSheet(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger className="vs-pages" aria-label={"Arrange pages in " + props.source.label}>
        Pages
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content onFocusCapture={revealDialogFocus} className="vs-window vs-sheet" onKeyDown={(e) => e.stopPropagation()}>
          <PageEditor {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// Keep edit history local to this dialog. Escape, Cancel and outside clicks
// discard the draft. Apply changes only this volume's references.
function PageEditor({ source, chapter, available, project, apply }: Props) {
  const [ids, setIds] = useState(() => (chapter ?? source).pieces.map((p) => p.id));
  const [selected, setSelected] = useState(ids[0]);
  const [rotations, setRotations] = useState(() => new Map(chapter?.rotations));
  const [crops, setCrops] = useState(() => new Map(chapter?.crops));
  const [pairs, setPairs] = useState<Spread[]>(chapter?.spreads ?? []);
  const [placements, setPlacements] = useState<Placement[]>(chapter?.placements ?? []);
  const library = useMemo(
    () => placementLibrary(available, source.shelfId),
    [available, source.shelfId],
  );
  const blocked = borrowedPages(project, source.key);
  for (const [id] of placements) blocked.add(id);
  const [warning, setWarning] = useState("");
  const [history, setHistory] = useState<
    {
      ids: string[];
      rotations: Map<string, Rotation>;
      crops: Map<string, Crop>;
      pairs: Spread[];
      placements: Placement[];
      selected: string;
    }[]
  >([]);
  const [target, setTarget] = useState("");
  const index = ids.indexOf(selected);
  const start = Math.floor(index / PER_SHEET) * PER_SHEET;
  const end = Math.min(start + PER_SHEET, ids.length);
  const destination = Number(target) - 1;
  const valid = Number.isInteger(destination) && destination >= 0 && destination < ids.length;
  const original = new Map(source.pieces.map((piece, i) => [piece.id, i + 1]));
  const placed = placePages(source, placements, library);
  const current = placed && orderPages(placed, ids, undefined, crops.size ? [...crops] : undefined);
  const page = placed?.pieces.find((piece) => piece.id === selected);
  const additions = new Map(placements);
  const origin = (id: string) => {
    const target = additions.get(id);
    return target === null
      ? "Inserted"
      : target
        ? "Replaces " + original.get(target)
        : "Original " + original.get(id);
  };
  const changed = ids.some((id, i) => original.get(id) !== i + 1);

  const pairFor = (id: string) => pairs.find((pair) => pair[0] === id || pair[1] === id);
  const selectedPair = pairFor(selected);
  const canJoin = !!ids[index + 1] && !pairFor(ids[index + 1]);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const command = useRef<Element | null>(null);
  // Repeated commands keep focus until the action disappears or reaches
  // its limit. At that point, continue on the page the user was editing.
  function rememberCommand() {
    const active = document.activeElement;
    const sheet = selectedButton.current?.closest(".vs-sheet");
    command.current = sheet && active?.closest(".vs-window") === sheet ? active : null;
  }
  useLayoutEffect(() => {
    const previous = command.current;
    command.current = null;
    if (!previous || (previous.isConnected && !previous.matches(":disabled"))) return;
    if (document.activeElement === previous || document.activeElement === document.body)
      selectedButton.current?.focus();
  });
  useEffect(() => {
    // On short screens the tools and thumbnails cannot both fit. Keep a
    // repeatable command in view while the keyboard user still has focus.
    const active = document.activeElement;
    const page = selectedButton.current;
    if (page && active && page.closest(".vs-sheet")?.contains(active))
      active.scrollIntoView({ block: "nearest" });
    else page?.scrollIntoView({ block: "nearest" });
  }, [index]);

  function select(id: string) {
    if (id !== selected) rememberCommand();
    setWarning("");
    setSelected(id);
    setTarget("");
  }
  function edit(
    next: string[],
    turns = rotations,
    trims = crops,
    joins = pairs,
    changes = placements,
  ) {
    if (joins.length && !validSpreads(next, joins)) {
      setWarning("Split the spread before moving its pages apart.");
      return;
    }
    setWarning("");
    if (next === ids && turns === rotations && trims === crops && joins === pairs) return;
    rememberCommand();
    setHistory([...history.slice(-19), { ids, rotations, crops, pairs, placements, selected }]);
    setPlacements(changes);
    setPairs(joins);
    setCrops(trims);
    setRotations(turns);
    setIds(next);
    setTarget("");
  }

  function place(id: string, replace: boolean) {
    const next = [...ids];
    next.splice(replace ? index : index + 1, replace ? 1 : 0, id);
    edit(next, rotations, crops, pairs, [...placements, [id, replace ? selected : null]]);
    select(id);
  }

  function revert() {
    const target = additions.get(selected);
    const next = [...ids];
    next.splice(index, 1, ...(target ? [target] : []));
    const turns = new Map(rotations);
    const trims = new Map(crops);
    turns.delete(selected);
    trims.delete(selected);
    edit(
      next,
      turns,
      trims,
      pairs,
      placements.filter(([id]) => id !== selected),
    );
    select(next[Math.min(index, next.length - 1)]);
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
            Pages changed. Applying this new order replaces previous placements, crops, rotations
            and spreads for the chapter. Cancel to keep them.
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
          const pair = pairFor(id);
          const side = pair && ((pair[0] === id) === (pair[2] === "ltr") ? "Left" : "Right");
          return (
            <button
              key={id}
              ref={id === selected ? selectedButton : undefined}
              aria-pressed={id === selected}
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
              <small>
                <strong>Page {start + i + 1}</strong>, {origin(id).toLowerCase()}
                {angle ? ", rotated " + angle + " degrees" : ""}
                {crop ? ", cropped" : ""}
                {side ? ", " + side + " side" : ""}
              </small>
            </button>
          );
        })}
      </div>
      <p role="status">
        {origin(selected)} is at page {index + 1} of {ids.length}. Rotation{" "}
        {rotations.get(selected) ?? 0}°.
      </p>
      <div className="vs-tools">
        {selectedPair ? (
          <Button
            tone="quiet"
            onClick={() =>
              edit(
                ids,
                rotations,
                crops,
                pairs.filter((pair) => pair !== selectedPair),
              )
            }
          >
            Split spread
          </Button>
        ) : (
          <label className="vs-join">
            Join with next
            <select
              value=""
              disabled={!canJoin}
              onChange={(e) => {
                const dir = e.target.value;
                if (dir === "ltr" || dir === "rtl")
                  edit(ids, rotations, crops, [...pairs, [selected, ids[index + 1], dir]]);
              }}
            >
              <option value="">Separate pages</option>
              <option value="ltr">Selected on left</option>
              <option value="rtl">Selected on right</option>
            </select>
          </label>
        )}
        {!selectedPair && current && (
          <>
            <PlacePage
              chapters={available}
              blocked={blocked}
              apply={place}
              replaceable={
                !additions.has(selected) && !rotations.has(selected) && !crops.has(selected)
              }
            />
            {additions.has(selected) && (
              <Button tone="quiet" onClick={revert}>
                {additions.get(selected) ? "Restore original" : "Remove insert"}
              </Button>
            )}
          </>
        )}
        <small>Spreads keep original scale and center both pages on white.</small>
      </div>
      {warning && <p role="alert">{warning}</p>}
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
            rememberCommand();
            setIds(history[history.length - 1].ids);
            setSelected(history[history.length - 1].selected);
            setPlacements(history[history.length - 1].placements);
            setRotations(history[history.length - 1].rotations);
            setCrops(history[history.length - 1].crops);
            setPairs(history[history.length - 1].pairs);
            setWarning("");
            setHistory(history.slice(0, -1));
            setTarget("");
          }}
        >
          <Undo2 size={16} /> Undo
        </Button>
        <Button
          tone="quiet"
          disabled={!changed || !current || !!placements.length}
          onClick={() => edit(source.pieces.map((p) => p.id))}
        >
          Library order
        </Button>
        <span />
        <Dialog.Close asChild>
          <Button tone="quiet">Cancel</Button>
        </Dialog.Close>
        <Dialog.Close asChild>
          <Button
            disabled={!current}
            onClick={() => apply(ids, rotations, crops, pairs, placements, library)}
          >
            Apply order
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
