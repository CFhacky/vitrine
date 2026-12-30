import { useEffect, useRef, useState } from "react";
import { pieceBlob } from "@/lib/cabinet-store";
import type { Chapter } from "@/lib/library";
import { closestPage, type createVisualIndex } from "@/lib/visual-match";

type Props = {
  index?: ReturnType<typeof createVisualIndex>;
  query: string;
  chapter: Chapter;
  selected: number;
  show: (index: number) => void;
};

type Match = { id: string; index: number; distance: number };

export function EditionLookup({ index, query, chapter, selected, show }: Props) {
  const request = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [results, setResults] = useState<Match[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  async function search() {
    if (request.current) return;
    const task = new AbortController();
    request.current = task;
    setResults([]);
    setBusy(true);
    setStatus("Checking the selected chapter on this device…");
    try {
      const reference = pieceBlob(query);
      if (!reference) throw Error("The first image is unavailable.");
      const candidates = chapter.pieces.flatMap(({ id }) => {
        const blob = pieceBlob(id);
        return blob ? [{ id, blob }] : [];
      });
      const missing = chapter.pieces.length - candidates.length;
      let skipped = missing;
      const report = (checked: number, unreadable: number) => {
        if (request.current !== task) return;
        skipped = missing + unreadable;
        setStatus(`Checking page layouts on this device… ${checked} of ${candidates.length}`);
      };
      report(0, 0);
      const ranked = await closestPage(reference, candidates, task.signal, index, report);
      task.signal.throwIfAborted();
      setResults(
        ranked.map((hit) => ({
          ...hit,
          index: chapter.pieces.findIndex((item) => item.id === hit.id),
        })),
      );
      setStatus(
        (ranked.length
          ? "A distance closer to 0 suggests a similar layout. Choose a page to compare by eye."
          : "No detailed, readable pages found in this chapter.") +
          (skipped
            ? ` Skipped ${skipped} of ${chapter.pieces.length} pages (unavailable or too little detail).`
            : ""),
      );
    } catch (error) {
      if (!task.signal.aborted)
        setStatus(
          error instanceof Error && !(error instanceof DOMException)
            ? error.message
            : "Cannot compare this image. Try a different page.",
        );
    } finally {
      if (request.current === task) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setStatus("Comparison cancelled.");
  }

  return (
    <div className="ve-lookup">
      <div className="ve-bar">
        <button ref={trigger} type="button" onClick={busy ? cancel : search}>
          {busy ? "Cancel search" : "Find similar pages"}
        </button>
        <p role="status">
          {status ||
            "Look for layouts like the first image in " + chapter.label + " of the second edition."}
        </p>
      </div>
      {results.length > 0 && (
        <div className="ve-bar" role="group" aria-label="Suggested pages in the second edition">
          {results.map(({ id, index, distance }) => (
            <button
              type="button"
              key={id}
              aria-pressed={index === selected}
              onClick={() => show(index)}
            >
              Page {index + 1} · distance {distance.toFixed(3)}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setResults([]);
              setStatus("");
              trigger.current?.focus();
            }}
          >
            Hide suggestions
          </button>
        </div>
      )}
    </div>
  );
}
