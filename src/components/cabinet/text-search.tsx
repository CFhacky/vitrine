import * as Dialog from "@radix-ui/react-dialog";
import { ScanText, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { pieceObjectUrl, useCabinet, UNSORTED_ID, type Piece } from "@/lib/cabinet-store";
import { buildLibrary } from "@/lib/library";
import { recognizePage } from "@/lib/local-ocr";
import { indexPageText, pageMatcher } from "@/lib/page-text-search";
import "./text-search.css";

type Props = { current: Piece; onJump: (id: string) => void };
const batch = 12;

function SearchPanel({ current, onJump }: Props) {
  const { pieces, shelves } = useCabinet();
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [limit, setLimit] = useState(batch);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  // Build only while the dialog is open. Use the same chapter and page
  // ordering as the notebook so opening a result lands at its citation.
  const pages = useMemo(() => {
    const visible = new Map(pieces.map((piece) => [piece.id, piece]));
    return buildLibrary(pieces, shelves, new Set(), UNSORTED_ID).flatMap((series) =>
      series.chapters.flatMap((chapter) =>
        chapter.pieces.flatMap(({ id }, i) => {
          const piece = visible.get(id);
          const index = piece && indexPageText(piece);
          if (!index) return [];
          return [{ id, label: series.name + " · " + chapter.label + " · p. " + (i + 1), index }];
        }),
      ),
    );
  }, [pieces, shelves]);
  const source = pages.find((page) => page.id === current.id)?.index.source;
  const results = useMemo(() => {
    const find = pageMatcher(query);
    if (!find) return null;
    return pages.flatMap(({ id, label, index }) => {
      const hit = find(index);
      return hit ? [{ id, label, source: index.source, hit }] : [];
    });
  }, [query, pages]);

  async function recognize() {
    if (active.current) return;
    const task = new AbortController();
    active.current = task;
    setBusy(true);
    setStatus("Starting recognition…");
    try {
      await recognizePage(current, task.signal, (message) => {
        if (!task.signal.aborted) setStatus(message);
      });
      if (!task.signal.aborted) setStatus("Recognition finished.");
    } catch (error) {
      if (!task.signal.aborted)
        setStatus(error instanceof Error ? error.message : "Recognition failed. Try again.");
    } finally {
      if (active.current === task) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <>
      <Dialog.Description>
        Search saved PDF text and English OCR across the library. Recognition runs on this device
        and can miss or misread words.
      </Dialog.Description>
      <label>
        Find words or a phrase
        <input
          type="search"
          autoComplete="off"
          spellCheck={false}
          maxLength={256}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPreview(null);
            setLimit(batch);
          }}
        />
      </label>
      <div className="vn-row">
        <span>{source ? "This page · " + source.toUpperCase() : "No text on this page"}</span>
        {busy ? (
          <button
            type="button"
            onClick={() => {
              active.current?.abort();
              setStatus("Recognition cancelled.");
            }}
          >
            Cancel recognition
          </button>
        ) : (
          !source && (
            <button type="button" className="vn-primary" onClick={recognize}>
              Recognize this page
            </button>
          )
        )}
      </div>
      <div role="status" aria-atomic="true">
        {status && <p>{status}</p>}
        <p>
          {results
            ? (results.length === 1 ? "1 matching page" : results.length + " matching pages") +
              " · "
            : ""}
          {pages.length} {pages.length === 1 ? "page" : "pages"} indexed
        </p>
      </div>
      {results && (
        <ol aria-label="Search results">
          {results.slice(0, limit).map(({ id, label, source, hit }) => {
            const expanded = preview === id;
            return (
              <li key={id}>
                <h3>{label}</h3>
                <p>
                  {source.toUpperCase()} · {hit.count} {hit.count === 1 ? "match" : "matches"}
                </p>
                <div>
                  {hit.before}
                  <mark>{hit.match}</mark>
                  {hit.after}
                </div>
                <div className="vn-row">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={(expanded ? "Hide" : "Preview") + " highlights on " + label}
                    onClick={() => setPreview(expanded ? null : id)}
                  >
                    {expanded ? "Hide" : "Preview"} highlights
                  </button>
                  <button
                    type="button"
                    aria-label={"Open page · " + label}
                    onClick={() => onJump(id)}
                  >
                    Open page
                  </button>
                </div>
                {expanded && (
                  <div className="vt-search-image">
                    <img alt={"Matches on " + label} src={pieceObjectUrl(id) ?? undefined} />
                    {hit.boxes.map(({ x, y, w, h }, i) => (
                      <span
                        aria-hidden="true"
                        key={i}
                        style={{
                          left: x * 100 + "%",
                          top: y * 100 + "%",
                          width: w * 100 + "%",
                          height: h * 100 + "%",
                        }}
                      />
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {results && results.length > limit && (
        <button type="button" onClick={() => setLimit(limit + batch)}>
          Show more pages
        </button>
      )}
    </>
  );
}

export function TextSearch({ current, onJump }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger aria-label="Search page text" title="Search page text">
        <ScanText />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vn-mask" />
        <Dialog.Content
          className="vn-sheet vt-search"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.querySelector<HTMLInputElement>(".vt-search input")?.focus();
          }}
          onKeyDown={(event) => event.stopPropagation()}
          onPaste={(event) => event.stopPropagation()}
        >
          <div className="vn-row">
            <Dialog.Title>Search page text</Dialog.Title>
            <Dialog.Close aria-label="Close text search">
              <X size={20} />
            </Dialog.Close>
          </div>
          <SearchPanel
            current={current}
            key={current.id}
            onJump={(id) => {
              setOpen(false);
              onJump(id);
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
