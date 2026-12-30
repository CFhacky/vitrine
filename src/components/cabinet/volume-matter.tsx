import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import { drawMatter, MATTER_LIMIT, type Matter, validMatter } from "@/lib/volume-matter";
import { Button } from "./button";

type Props = { value?: Matter; apply: (matter?: Matter) => void };

export function VolumeMatter(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button tone="quiet">Front and back</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content onFocusCapture={revealDialogFocus}
          className="vs-window vs-sheet"
          onKeyDown={(e) => e.stopPropagation()}
          onPaste={(e) => e.stopPropagation()}
        >
          <Editor {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Editor({ value, apply }: Props) {
  const [draft, setDraft] = useState<Matter>(value ?? { front: "", back: "" });
  const [side, setSide] = useState<keyof Matter>("front");
  const [error, setError] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = draft[side];
  const valid = validMatter(draft);
  useEffect(() => {
    try {
      if (canvas.current && valid && text.trim()) drawMatter(canvas.current, text);
      setError("");
    } catch {
      setError("Could not preview the page. Check its length and browser support.");
    }
  }, [text, valid]);
  return (
    <>
      <Dialog.Title className="vt-heading">Front and back matter</Dialog.Title>
      <Dialog.Description>
        Add a title page or closing note. Leave either blank to omit it. Each page uses local fonts
        and exports as a 1600 × 2400 image. Check the preview for missing characters.
      </Dialog.Description>
      <div className="vs-matter">
        <div>
          {(["front", "back"] as const).map((key) => (
            <label key={key}>
              {key === "front" ? "Front page text" : "Back page text"}
              <textarea
                value={draft[key]}
                rows={5}
                maxLength={MATTER_LIMIT}
                onFocus={() => setSide(key)}
                onChange={(e) => {
                  setSide(key);
                  setDraft({ ...draft, [key]: e.target.value });
                }}
              />
              <small>
                {draft[key].length} / {MATTER_LIMIT} characters · 16 lines
              </small>
            </label>
          ))}
        </div>
        {valid && text.trim() ? (
          <canvas ref={canvas} aria-label={side + " page preview"} />
        ) : (
          <p>{valid ? "This page will be omitted." : "Use up to 16 lines per page."}</p>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <Dialog.Close asChild>
          <Button tone="quiet">Cancel</Button>
        </Dialog.Close>
        <span />
        <Dialog.Close asChild>
          <Button
            disabled={!valid || !!error}
            onClick={() => {
              const front = draft.front.trim(),
                back = draft.back.trim();
              apply(front || back ? { front, back } : undefined);
            }}
          >
            Apply text pages
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
