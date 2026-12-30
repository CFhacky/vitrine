import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, ArrowRight, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import type { Chapter } from "@/lib/library";
import { movePage, orderPages } from "@/lib/studio";
import { Button } from "./button";

const PER_SHEET = 24;

type Props = {
  source: Chapter;
  chapter: Chapter | null;
  apply: (ids: string[]) => void;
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
  const [history, setHistory] = useState<string[][]>([]);
  const [target, setTarget] = useState("");
  const index = ids.indexOf(selected);
  const start = Math.floor(index / PER_SHEET) * PER_SHEET;
  const end = Math.min(start + PER_SHEET, ids.length);
  const destination = Number(target) - 1;
  const valid = Number.isInteger(destination) && destination >= 0 && destination < ids.length;
  const original = new Map(source.pieces.map((piece, i) => [piece.id, i + 1]));
  const current = orderPages(source, ids);
  const changed = ids.some((id, i) => original.get(id) !== i + 1);

  const selectedButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selectedButton.current?.scrollIntoView({ block: "nearest" });
  }, [index]);

  function select(id: string) {
    setSelected(id);
    setTarget("");
  }
  function edit(next: string[]) {
    if (next === ids) return;
    setHistory([...history.slice(-19), ids]);
    setIds(next);
    setTarget("");
  }

  return (
    <>
      <div>
        <Dialog.Title className="vt-heading">{source.label} · Contact sheet</Dialog.Title>
        <Dialog.Description>
          Choose a page and move it within this chapter. Apply, then save the volume to keep the
          order.
        </Dialog.Description>
      </div>
      {!current ? (
        <p role="alert">Pages changed while editing. Cancel and reopen this sheet.</p>
      ) : (
        !chapter && (
          <p role="alert">
            The saved order no longer matches. Review the current library pages before applying a
            new order.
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
          return (
            <button
              key={id}
              ref={id === selected ? selectedButton : undefined}
              aria-pressed={id === selected}
              aria-label={"Page " + (start + i + 1) + ", original " + original.get(id)}
              onClick={() => select(id)}
            >
              {url ? <img src={url} alt="" loading="lazy" /> : <span>Unavailable</span>}
              <strong>{start + i + 1}</strong>
              <small>Original {original.get(id)}</small>
            </button>
          );
        })}
      </div>
      <p role="status">
        Original {original.get(selected)} is at page {index + 1} of {ids.length}.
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
            setIds(history[history.length - 1]);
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
          <Button disabled={!current} onClick={() => apply(ids)}>
            Apply order
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
