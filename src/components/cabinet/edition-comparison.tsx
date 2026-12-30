import * as Dialog from "@radix-ui/react-dialog";
import { dialogFocus } from "./dialog-focus";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { pieceBlob, pieceObjectUrl } from "@/lib/cabinet-store";
import type { Chapter, Series } from "@/lib/library";
import type { SeriesRecords } from "@/lib/series-metadata";
import { createVisualIndex, createVisualPageKey } from "@/lib/visual-match";
import { EditionLookup } from "./edition-lookup";
import "./edition-comparison.css";

type Props = { current: Series; alternatives: Series[]; records: SeriesRecords };

// Match the ordinal shown by the chapter picker when different sources
// share a printed chapter number. Keep source URLs out of the description.
function releasePosition(book: Series, chapter: Chapter) {
  return book.chapters.some((item) => item.key !== chapter.key && item.label === chapter.label)
    ? " (item " + (book.chapters.indexOf(chapter) + 1) + " of " + book.chapters.length + ")"
    : "";
}

function Pair({ current, alternatives, records }: Props) {
  const [otherId, setOther] = useState(alternatives[0].shelfId);
  const [leftId, setLeftId] = useState(current.chapters[0].key);
  const [rightId, setRightId] = useState(alternatives[0].chapters[0].key);
  const [leftPage, setLeftPage] = useState(0);
  const [rightPage, setRightPage] = useState(0);
  const [overlay, setOverlay] = useState(false);
  const [opacity, setOpacity] = useState(50);

  const preview = useRef<HTMLDivElement>(null);
  const directions = useId();
  const instructions = useRef<HTMLParagraphElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const pressed = useRef<HTMLButtonElement | null>(null);

  function revealPreview() {
    if (preview.current === document.activeElement)
      preview.current?.scrollIntoView({ block: "nearest" });
  }
  // Text zoom can reflow the instructions without resizing the dialog.
  useLayoutEffect(() => {
    if (!instructions.current) return;
    const observer = new ResizeObserver(revealPreview);
    observer.observe(instructions.current);
    return () => observer.disconnect();
  }, []);

  // At either end the last turn disables its own button. Keep keyboard
  // navigation on the available turn without moving focus from the preview.
  useLayoutEffect(() => {
    if (pressed.current?.disabled) {
      const reverse = pressed.current === next.current ? previous : next;
      reverse.current?.focus();
    }
    pressed.current = null;
    // A turn clears the suggestions above the preview. WebKit can leave
    // part of the focused pair clipped after that shift.
    revealPreview();
  }, [leftPage, rightPage]);

  const name = (book: Series) => {
    const label = records[book.shelfId]?.edition;
    return label ? book.name + " · " + label : book.name;
  };
  const other = alternatives.find((book) => book.shelfId === otherId);
  const left = current.chapters.find((ch) => ch.key === leftId);
  const right = other?.chapters.find((ch) => ch.key === rightId);
  // A library refresh rebuilds every chapter object, even for an unrelated
  // edit. Keep unchanged samples while the comparison chapter stays open.
  const chapterKey = right?.key;
  const comparison = useMemo(
    () => chapterKey ? { index: createVisualIndex(), pageKey: createVisualPageKey(pieceBlob) } : null,
    [chapterKey],
  );
  // A repair or undo keeps the page ID. Invalidate suggestions and any
  // pending search when the images or their order change, but not when
  // the reader merely selects another suggested page.
  const candidateKey = useMemo(
    () => comparison && JSON.stringify(right?.pieces.map(comparison.pageKey)),
    [right, comparison],
  );
  const first = left?.pieces[leftPage];
  const second = right?.pieces[rightPage];
  if (!comparison || !other || !left || !right || !first || !second)
    return <p role="alert">The selection changed. Reopen the comparison to choose new pages.</p>;

  const leftPosition = releasePosition(current, left);
  const rightPosition = releasePosition(other, right);
  const atStart = leftPage === 0 || rightPage === 0;
  const atEnd = leftPage + 1 === left.pieces.length || rightPage + 1 === right.pieces.length;
  function step(offset: -1 | 1, button?: HTMLButtonElement) {
    if (offset < 0 ? atStart : atEnd) return;
    if (button === document.activeElement) pressed.current = button;
    setLeftPage(leftPage + offset);
    setRightPage(rightPage + offset);
  }

  const controls = (
    side: string,
    book: Series,
    key: string,
    page: number,
    chapterChange: (value: string) => void,
    pageChange: (value: number) => void,
  ) => {
    const chapter = book.chapters.find((item) => item.key === key)!;
    const piece = chapter.pieces[page];
    return (
      <fieldset>
        <legend>
          {side}
          {/* The native select may clip a long title at high text zoom. */}
          {book !== current && <span aria-hidden="true"> · {name(book)}</span>}
        </legend>
        {book === current ? (
          <strong>{name(book)}</strong>
        ) : (
          <select
            aria-label="Second edition"
            value={book.shelfId}
            onChange={(event) => {
              const next = alternatives.find((item) => item.shelfId === event.target.value)!;
              setOther(next.shelfId);
              chapterChange(next.chapters[0].key);
              pageChange(0);
            }}
          >
            {alternatives.map((item) => (
              <option key={item.shelfId} value={item.shelfId}>
                {name(item)}
              </option>
            ))}
          </select>
        )}
        <select
          aria-label={side + " chapter"}
          value={key}
          onChange={(event) => {
            chapterChange(event.target.value);
            pageChange(0);
          }}
        >
          {book.chapters.map((item, i) => (
            <option key={item.key} value={item.key}>
              {i + 1}. {item.label}
            </option>
          ))}
        </select>
        <select
          aria-label={side + " page"}
          value={page}
          onChange={(event) => pageChange(Number(event.target.value))}
        >
          {chapter.pieces.map((p, i) => (
            <option key={p.id} value={i}>
              Page {i + 1} of {chapter.pieces.length}
            </option>
          ))}
        </select>
        <p>
          {piece.width} × {piece.height} px
        </p>
      </fieldset>
    );
  };

  return (
    <>
      <div className="ve-pair">
        {controls("First", current, leftId, leftPage, setLeftId, setLeftPage)}
        {controls("Second", other, rightId, rightPage, setRightId, setRightPage)}
      </div>
      <div className="ve-bar">
        <button
          ref={previous}
          type="button"
          disabled={atStart}
          onClick={(event) => step(-1, event.currentTarget)}
        >
          Previous pair
        </button>
        <button
          ref={next}
          type="button"
          disabled={atEnd}
          onClick={(event) => step(1, event.currentTarget)}
        >
          Next pair
        </button>
        <label>
          <input
            type="checkbox"
            checked={overlay}
            onChange={(event) => setOverlay(event.target.checked)}
          />{" "}
          Overlay pages
        </label>
        {overlay && (
          <label className="ve-opacity">
            Second opacity
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={opacity}
              aria-valuetext={opacity + "%"}
              onChange={(event) => setOpacity(Number(event.target.value))}
            />
            <span aria-hidden="true">{opacity}%</span>
          </label>
        )}
      </div>
      <EditionLookup
        key={JSON.stringify([comparison.pageKey(first), other.shelfId, right.key]) + candidateKey}
        index={comparison.index}
        query={first.id}
        chapter={right}
        selected={rightPage}
        show={(index) => {
          setRightPage(index);
          preview.current?.focus({ preventScroll: true });
          preview.current?.scrollIntoView({ block: "nearest" });
        }}
      />
      <p id={directions} ref={instructions}>
        With the images in focus, use the left and right arrows to turn both pages.
      </p>
      <div
        ref={preview}
        role="group"
        aria-label="Compared pages"
        aria-describedby={directions}
        aria-keyshortcuts="ArrowLeft ArrowRight"
        tabIndex={0}
        className="ve-pair ve-images"
        data-overlay={overlay}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          step(event.key === "ArrowLeft" ? -1 : 1);
        }}
      >
        <img
          alt={name(current) + ", " + left.label + leftPosition + ", page " + (leftPage + 1)}
          src={pieceObjectUrl(first.id) ?? undefined}
        />
        <img
          alt={name(other) + ", " + right.label + rightPosition + ", page " + (rightPage + 1)}
          style={{ opacity: overlay ? opacity / 100 : 1 }}
          src={pieceObjectUrl(second.id) ?? undefined}
        />
      </div>
      <p role="status">
        First page {leftPage + 1}{leftPosition} · Second page {rightPage + 1}{rightPosition}
      </p>
    </>
  );
}

export function EditionComparison(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger>Compare editions</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vm-mask" />
        <Dialog.Content
          className="ve-compare scroll-py-1"
          {...dialogFocus}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <div className="ve-bar">
            <Dialog.Title>Compare editions</Dialog.Title>
            <Dialog.Close aria-label="Close comparison">
              <X size={20} />
            </Dialog.Close>
          </div>
          <Dialog.Description>
            Align pages by hand, then turn both together. Comparing leaves your reading history
            unchanged.
          </Dialog.Description>
          <Pair {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
