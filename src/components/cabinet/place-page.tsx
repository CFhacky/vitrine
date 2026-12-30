import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import type { Chapter } from "@/lib/library";
import { pieceObjectUrl } from "@/lib/cabinet-store";
import { Button } from "./button";

type Props = {
  chapters: Chapter[];
  blocked: Set<string>;
  replaceable: boolean;
  apply: (id: string, replace: boolean) => void;
};

export function PlacePage(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button tone="quiet">Insert or replace</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/60" />
        <Dialog.Content onFocusCapture={revealDialogFocus}
          className="vs-window vs-crop"
          onKeyDown={(event) => event.stopPropagation()}
        >
          <PlacementDraft {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PlacementDraft({ chapters, blocked, replaceable, apply }: Props) {
  const [key, setKey] = useState(chapters[0]?.key);
  const [position, setPosition] = useState("1");
  const chapter = chapters.find((ch) => ch.key === key);
  const page = chapter?.pieces[Number(position) - 1];
  const url = page && pieceObjectUrl(page.id);
  const valid = page && url && !blocked.has(page.id);
  return (
    <>
      <Dialog.Title className="vt-heading">Choose a library page</Dialog.Title>
      <Dialog.Description>
        Use a page from another chapter of this series outside the volume. Keep the source chapter
        in your library for future exports.
      </Dialog.Description>
      {chapter ? (
        <>
          <div className="vs-tools">
            <label className="vs-join">
              Source chapter
              <select
                value={key}
                onChange={(event) => {
                  setKey(event.target.value);
                  setPosition("1");
                }}
              >
                {chapters.map((ch, index) => (
                  <option value={ch.key} key={ch.key}>
                    {index + 1}. {ch.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Source page
              <input
                type="number"
                min={1}
                max={chapter.pieces.length}
                value={position}
                onChange={(event) => setPosition(event.target.value)}
              />
              of {chapter.pieces.length}
            </label>
          </div>
          <div className="vs-crop-preview">
            {url && <img src={url} alt="Chosen library page" />}
          </div>
          {!page ? (
            <p role="alert">Choose a valid page number.</p>
          ) : !url ? (
            <p role="alert">Page unavailable.</p>
          ) : !valid ? (
            <p role="alert">This image already appears in the volume.</p>
          ) : null}
          {!replaceable && <p>To replace a page, select an original without crops or rotations.</p>}
        </>
      ) : (
        <p>Remove a chapter from this volume or import another chapter into this series first.</p>
      )}
      <footer>
        <Dialog.Close asChild>
          <Button tone="quiet">Cancel placement</Button>
        </Dialog.Close>
        <span />
        <Dialog.Close asChild>
          <Button disabled={!valid || !replaceable} onClick={() => page && apply(page.id, true)}>
            Replace selected
          </Button>
        </Dialog.Close>
        <Dialog.Close asChild>
          <Button disabled={!valid} onClick={() => page && apply(page.id, false)}>
            Insert after
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
