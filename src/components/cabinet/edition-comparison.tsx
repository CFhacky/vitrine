import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { X } from "lucide-react";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import type { Series } from "@/lib/library";
import type { SeriesRecords } from "@/lib/series-metadata";
import { EditionLookup } from "./edition-lookup";
import "./edition-comparison.css";

type Props = { current: Series; alternatives: Series[]; records: SeriesRecords };

function Pair({ current, alternatives, records }: Props) {
  const [otherId, setOther] = useState(alternatives[0].shelfId);
  const [leftId, setLeftId] = useState(current.chapters[0].key);
  const [rightId, setRightId] = useState(alternatives[0].chapters[0].key);
  const [leftPage, setLeftPage] = useState(0);
  const [rightPage, setRightPage] = useState(0);
  const [overlay, setOverlay] = useState(false);
  const [opacity, setOpacity] = useState(50);

  const name = (book: Series) => {
    const label = records[book.shelfId]?.edition;
    return label ? book.name + " · " + label : book.name;
  };
  const other = alternatives.find((book) => book.shelfId === otherId);
  const left = current.chapters.find((ch) => ch.key === leftId);
  const right = other?.chapters.find((ch) => ch.key === rightId);
  const first = left?.pieces[leftPage];
  const second = right?.pieces[rightPage];
  if (!other || !left || !right || !first || !second)
    return <p role="alert">The selection changed. Reopen the comparison to choose new pages.</p>;

  function step(offset: number) {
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
        <legend>{side}</legend>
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
        <button type="button" disabled={leftPage === 0 || rightPage === 0} onClick={() => step(-1)}>
          Previous pair
        </button>
        <button
          type="button"
          disabled={leftPage + 1 === left.pieces.length || rightPage + 1 === right.pieces.length}
          onClick={() => step(1)}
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
          <label>
            Second opacity
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={opacity}
              onChange={(event) => setOpacity(Number(event.target.value))}
            />
            {opacity}%
          </label>
        )}
      </div>
      <EditionLookup
        key={JSON.stringify([first.id, other.shelfId, right.key])}
        query={first.id}
        chapter={right}
        selected={rightPage}
        show={setRightPage}
      />
      <div className="ve-pair ve-images" data-overlay={overlay}>
        <img
          alt={name(current) + ", " + left.label + ", page " + (leftPage + 1)}
          src={pieceObjectUrl(first.id) ?? undefined}
        />
        <img
          alt={name(other) + ", " + right.label + ", page " + (rightPage + 1)}
          style={{ opacity: overlay ? opacity / 100 : 1 }}
          src={pieceObjectUrl(second.id) ?? undefined}
        />
      </div>
      <p role="status">
        First page {leftPage + 1} · Second page {rightPage + 1}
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
        <Dialog.Content className="ve-compare" onKeyDown={(event) => event.stopPropagation()}>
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
