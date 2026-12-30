import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import { pieceBlob } from "@/lib/cabinet-store";
import { previewSeam } from "@/lib/seam-review";
import { Button } from "./button";
import { dialogFocus } from "./dialog-focus";

type Props = {
  pieces: { id: string }[];
  pairs: [number, number][];
  disabled: boolean;
  stitch: (pair: [number, number]) => void;
};

export function SeamReview(props: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button tone="quiet" disabled={props.disabled}>
          Review seams
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <Dialog.Content {...dialogFocus} className="vs-window" onKeyDown={(event) => event.stopPropagation()}>
          <Review {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Review({ pieces, pairs, disabled, stitch }: Props) {
  const [index, setIndex] = useState(0);
  const pair = pairs[Math.min(index, pairs.length - 1)];
  const upper = pieces[pair[0]].id;
  const lower = pieces[pair[1]].id;
  return (
    <>
      <Dialog.Title className="vt-heading">Review split pages</Dialog.Title>
      <Dialog.Description>
        Dimensions suggest a possible cut. Compare the rows above and below the center before
        joining. Similar edges can occur on unrelated pages.
      </Dialog.Description>
      <div className="vs-line">
        <Button tone="quiet" disabled={!index} onClick={() => setIndex(index - 1)}>
          Previous
        </Button>
        <span>
          {index + 1} of {pairs.length}
        </span>
        <Button
          tone="quiet"
          disabled={index >= pairs.length - 1}
          onClick={() => setIndex(index + 1)}
        >
          Next
        </Button>
      </div>
      <strong>
        Pages {pair[0] + 1} and {pair[1] + 1}
      </strong>
      <Preview
        key={JSON.stringify([upper, lower])}
        upper={upper}
        lower={lower}
        disabled={disabled}
        join={() => stitch(pair)}
      />
    </>
  );
}

function Preview({
  upper,
  lower,
  disabled,
  join,
}: {
  upper: string;
  lower: string;
  disabled: boolean;
  join: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<Awaited<ReturnType<typeof previewSeam>>>();
  const [error, setError] = useState(false);
  const [actual, setActual] = useState(false);
  useEffect(() => {
    let live = true;
    const top = pieceBlob(upper);
    const bottom = pieceBlob(lower);
    if (top && bottom && canvas.current) {
      void previewSeam(top, bottom, canvas.current).then(
        (report) => {
          if (live) setResult(report);
        },
        () => {
          if (live) setError(true);
        },
      );
    } else setError(true);
    return () => {
      live = false;
    };
  }, [upper, lower]);
  return (
    <>
      <div className="overflow-auto bg-black" tabIndex={0} aria-label="Seam image">
        <canvas
          ref={canvas}
          className={actual ? "max-w-none" : "w-full"}
          aria-label="Proposed cut at the center of the two page edges"
        />
      </div>
      {result ? (
        <>
          <strong>{result.signal}</strong>
          <p role="status">
            Mean channel difference {result.mean} of 255. {result.abrupt}% of columns change
            sharply.
            {result.widthGap ? " Widths differ by " + result.widthGap + " pixels." : ""}
          </p>
          <label className="vs-addresses">
            <input type="checkbox" checked={actual} onChange={(e) => setActual(e.target.checked)} />
            Show at actual size
          </label>
        </>
      ) : error ? (
        <p role="alert">Cannot preview these pages. Check their dimensions and original files.</p>
      ) : (
        <p role="status">Comparing edges…</p>
      )}
      <footer>
        <Dialog.Close asChild>
          <Button tone="quiet">Close review</Button>
        </Dialog.Close>
        <span />
        <Dialog.Close asChild>
          <Button disabled={!result || disabled} onClick={join}>
            Stitch this pair
          </Button>
        </Dialog.Close>
      </footer>
    </>
  );
}
