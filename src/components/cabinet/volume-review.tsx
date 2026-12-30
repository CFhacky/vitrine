import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getCabinetSnapshot, pieceBlob } from "@/lib/cabinet-store";
import type { StudioChapter, Volume } from "@/lib/studio";
import { reviewVolume } from "@/lib/volume-review";
import { Button } from "./button";

type Props = { chapters: StudioChapter[]; print: Volume["print"]; pageOffset: number };
type Report = Awaited<ReturnType<typeof reviewVolume>>;

export function VolumeReview({ chapters, print, pageOffset }: Props) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button disabled={!chapters.length} tone="quiet">
          Check pages
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content onFocusCapture={revealDialogFocus} className="vs-window vs-sheet" onKeyDown={(e) => e.stopPropagation()}>
          <CheckPages chapters={chapters} print={print} pageOffset={pageOffset} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function CheckPages({ chapters, print, pageOffset }: Props) {
  const [report, setReport] = useState<Report>();
  const [minimum, setMinimum] = useState(150);
  const [count, setCount] = useState<number>();
  const [error, setError] = useState("");
  const current = useRef<AbortController | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const total = chapters.reduce((sum, chapter) => sum + chapter.pieces.length, 0);
  const busy = count !== undefined;
  useEffect(() => () => current.current?.abort(), []);

  // The report changes the dialog height. Reveal the result without
  // moving focus back from Cancel if the user has already tabbed away.
  useLayoutEffect(() => {
    if (status.current === document.activeElement)
      status.current?.scrollIntoView({ block: "start" });
  }, [busy, report, error]);

  async function run() {
    status.current?.focus({ preventScroll: true });
    const controller = new AbortController();
    current.current = controller;
    setReport(undefined);
    setError("");
    setCount(0);
    try {
      const baseline = new Map(
        getCabinetSnapshot().pieces.map((piece) => [piece.id, piece.sourceDigest]),
      );
      const result = await reviewVolume({
        chapters,
        pageOffset,
        print,
        minimumPpi: minimum,
        signal: controller.signal,
        original: (id) => ({ blob: pieceBlob(id), digest: baseline.get(id) }),
        progress: setCount,
      });
      setReport(result);
    } catch {
      if (!controller.signal.aborted) setError("The review stopped. Reopen the volume and retry.");
    } finally {
      if (!controller.signal.aborted) setCount(undefined);
    }
  }

  function download() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "volume-review.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  return (
    <>
      <Dialog.Title className="vt-heading">Check volume pages</Dialog.Title>
      <Dialog.Description>
        Review {total} artwork pages in export order, excluding generated text pages. Checks the
        current originals for unreadable images, repeated bytes and changed checksums. No pages are
        removed.
      </Dialog.Description>
      {print && (
        <label>
          Flag print resolution below
          <select
            disabled={busy}
            value={minimum}
            onChange={(e) => {
              setReport(undefined);
              setMinimum(Number(e.target.value));
            }}
          >
            {[100, 150, 200, 300].map((n) => (
              <option key={n} value={n}>
                {n} ppi
              </option>
            ))}
          </select>
        </label>
      )}
      <p role="status" ref={status} tabIndex={-1}>
        {busy
          ? "Checked " + count + " of " + total
          : report
            ? report.total +
              " checked · " +
              report.flagged +
              " flagged · " +
              report.unverified +
              " without checksum verification"
            : error}
      </p>
      {report && (
        <p>
          Original samples · {report.originals.colour} colour · {report.originals.limitedColour}{" "}
          limited colour · {report.originals.monochrome} monochrome · {report.originals.unsampled}{" "}
          unavailable. Small details and subtle tints can escape sampling.
        </p>
      )}
      <ol
        aria-label="Page findings"
        className="max-h-[60dvh] shrink-0 overflow-auto"
        tabIndex={report?.flagged ? 0 : undefined}
      >
        {report?.rows
          .filter((row) => row.issues.length)
          .slice(0, 100)
          .map((row) => (
            <li key={row.section + "-" + row.position} className="border-b border-line py-2">
              <strong>
                Page {row.page}
                {row.side ? ", " + row.side : ""}
              </strong>{" "}
              · Chapter {row.section} in volume, page {row.position}
              {row.originalProfile && <small> · {row.originalProfile.palette}</small>}
              <p>{row.issues.join(" ")}</p>
            </li>
          ))}
      </ol>
      {report && (
        <p>
          Showing up to 100 flagged pages. The JSON report lists every page by position and omits
          titles, addresses and hashes.
        </p>
      )}
      <footer>
        <Dialog.Close asChild>
          <Button tone="quiet">{busy ? "Cancel review" : "Close review"}</Button>
        </Dialog.Close>
        <span />
        {report && (
          <Button tone="quiet" onClick={download}>
            Download report
          </Button>
        )}
        <Button disabled={busy} onClick={() => void run()}>
          Run review
        </Button>
      </footer>
    </>
  );
}
