import * as Dialog from "@radix-ui/react-dialog";
import { revealDialogFocus } from "./dialog-focus";
import { ScanText, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pieceObjectUrl, useCabinet, UNSORTED_ID, type Piece } from "@/lib/cabinet-store";
import { buildLibrary } from "@/lib/library";
import { identifyModel, NoTextFound, recognizePage } from "@/lib/local-ocr";
import type { TextBox } from "@/lib/page-text";
import { indexPageText, pageMatcher } from "@/lib/page-text-search";
import { readThrough } from "@/lib/notebook-subjects";
import { readProgress } from "@/lib/progress";
import { pageIndex } from "@/lib/page-targets";
import { NotebookSubjects } from "./notebook-subjects";
import "./text-search.css";

type Props = { current: Piece; onJump: (id: string) => void };
const batch = 12;

// An async message can grow below the fold long after the initiating
// control received focus. Reveal the pair only while focus is still there.
// At high zoom the control itself takes priority if both cannot fit.
function revealFeedback(control: HTMLElement | null, message: HTMLElement | null) {
  if (!control || control !== document.activeElement || !message?.textContent) return;
  message.scrollIntoView({ block: "nearest" });
  control.scrollIntoView({ block: "nearest" });
}

// Browser decoders and file readers can include private paths in exceptions.
// Keep known recovery guidance and never put raw diagnostics in a live region.
function recognitionMessage(error: unknown) {
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "Recognition timed out. Try again.";
  if (error instanceof Error && [
    "Verify this image before recognizing text. The checksum is missing or does not match.",
    "Source checksum does not match.",
    "OCR supports pages up to 48 megapixels.",
    "This page already contains PDF text.",
    "This page already has PDF text.",
    "No English text found.",
    "No French text found.",
    "No Spanish text found.",
    "Text changed during recognition. Reload to review the saved result.",
    "Page changed. Verify again before editing.",
    "This browser is out of room for more pictures.",
  ].includes(error.message)) return error.message;
  return "Recognition failed. Check the image and free space.";
}

// A single Tab stop for all contributing boxes, including a phrase split
// across distant lines. The next Tab goes to Open page.
function HighlightPreview({ id, label, boxes }: { id: string; label: string; boxes: TextBox[] }) {
  const prefix = useId();
  const preview = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  function reveal() {
    if (list.current === document.activeElement)
      list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "center" });
  }
  useLayoutEffect(reveal, [index]);
  // Rotation changes the viewport. Text zoom can move a highlight even
  // when the image itself keeps its size, as the instruction above it wraps.
  useLayoutEffect(() => {
    const box = preview.current;
    if (!box) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    const dialog = box.closest('[role="dialog"]');
    if (dialog) observer.observe(dialog);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={preview} className="w-full">
      <p id={prefix}>Use the up and down arrows to move between highlighted areas.</p>
      <div className="vt-search-image">
        <img alt={"Matches on " + label} src={pieceObjectUrl(id) ?? undefined} onLoad={reveal} />
        <div
          ref={list}
          role="listbox"
          tabIndex={0}
          aria-label={"Highlights on " + label}
          aria-describedby={prefix}
          aria-activedescendant={prefix + "-" + index}
          onFocus={reveal}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key === "ArrowDown") setIndex(Math.min(boxes.length - 1, index + 1));
            else if (event.key === "ArrowUp") setIndex(Math.max(0, index - 1));
            else if (event.key === "Home") setIndex(0);
            else if (event.key === "End") setIndex(boxes.length - 1);
            else return;
            event.preventDefault();
          }}
        >
          {boxes.map(({ x, y, w, h, text }, i) => (
            <span
              key={i}
              id={prefix + "-" + i}
              role="option"
              aria-label={text}
              aria-selected={index === i}
              onClick={() => setIndex(i)}
              style={{ left: x * 100 + "%", top: y * 100 + "%", width: w * 100 + "%", height: h * 100 + "%" }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function SearchPanel({ current, onJump }: Props) {
  const { pieces, shelves } = useCabinet();
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [limit, setLimit] = useState(batch);
  // The last batch removes the pagination button. Continue from the first
  // new result without stealing focus when typing or changing scope.
  const firstNew = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (limit > batch) firstNew.current?.focus();
  }, [limit]);
  const [throughOnly, setThroughOnly] = useState(false);
  const [showSubjects, setShowSubjects] = useState(false);
  const [status, setStatus] = useState("");
  const [failure, setFailure] = useState("");
  const problem = useRef<HTMLParagraphElement>(null);
  const focusProblem = useRef(false);
  useLayoutEffect(() => {
    if (failure && focusProblem.current) {
      problem.current?.focus();
      problem.current?.scrollIntoView({ block: "start" });
    }
    focusProblem.current = false;
  }, [failure]);
  const modelInput = useRef<HTMLInputElement>(null);
  const modelHint = useId();
  const modelStatus = useId();
  const modelFeedback = useRef<HTMLParagraphElement>(null);
  const [model, setModel] = useState<{ file: File; label?: string; invalid?: boolean }>();
  useLayoutEffect(() => {
    revealFeedback(modelInput.current, modelFeedback.current);
  }, [model]);
  async function selectModel(file?: File) {
    setFailure("");
    setStatus("");
    setModel(file ? { file } : undefined);
    if (!file) return;
    // Match by content, even when a file is renamed. A slower earlier
    // selection must not overwrite a replacement or a reset to English.
    try {
      const { label } = await identifyModel(file);
      setModel((current) => current?.file === file ? { file, label } : current);
    } catch {
      setModel((current) => current?.file === file ? { file, invalid: true } : current);
    }
  }
  const [phase, setPhase] = useState<"idle" | "running" | "stopping">("idle");
  const busy = phase !== "idle";
  const field = useRef<HTMLInputElement>(null);
  // The store can remove the language chooser before recognition resolves.
  // Capture focus while the summary is still connected, before Radix moves
  // it to the dialog root. Leave anyone already searching where they are.
  const lostChooserFocus = useRef(false);
  const attachChooser = useCallback((chooser: HTMLDetailsElement | null) => {
    if (!chooser) return;
    return () => {
      lostChooserFocus.current = chooser.contains(document.activeElement);
    };
  }, []);
  useLayoutEffect(() => {
    if (!lostChooserFocus.current) return;
    lostChooserFocus.current = false;
    field.current?.focus();
    field.current?.scrollIntoView({ block: "nearest" });
  });
  const cancelButton = useRef<HTMLButtonElement>(null);
  const recognizeButton = useRef<HTMLButtonElement>(null);
  const recognitionFeedback = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const trigger = chapterRun.current ? chapterButton.current ?? recognizeButton.current : recognizeButton.current;
    revealFeedback(cancelButton.current ?? trigger, recognitionFeedback.current);
  }, [phase]);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  // Build only while the dialog is open. Use the same chapter and page
  // ordering as the notebook so opening a result lands at its citation.
  const library = useMemo(
    () => buildLibrary(pieces, shelves, new Set(), UNSORTED_ID),
    [pieces, shelves],
  );
  const visibleId = useMemo(() => pageIndex(pieces), [pieces]);
  const allowed = useMemo(
    () =>
      readThrough(
        library.find((series) => series.shelfId === current.shelfId),
        current.id,
        new Set(readProgress().seen),
      ),
    [library, current.id, current.shelfId],
  );
  const pages = useMemo(() => {
    const visible = new Map(pieces.map((piece) => [piece.id, piece]));
    return library.flatMap((series) =>
      series.chapters.flatMap((chapter) =>
        chapter.pieces.flatMap(({ id }, i) => {
          if (throughOnly && !allowed.has(id)) return [];
          const piece = visible.get(id);
          const index = piece && indexPageText(piece);
          if (!index) return [];
          return [{ id, label: series.name + " · " + chapter.label + " · p. " + (i + 1), index }];
        }),
      ),
    );
  }, [pieces, library, throughOnly, allowed]);
  const source = pages.find((page) => page.id === current.id)?.index.source;
  const results = useMemo(() => {
    const find = pageMatcher(query);
    if (!find) return null;
    return pages.flatMap(({ id, label, index }) => {
      const hit = find(index);
      return hit ? [{ id, label, source: index.source, hit }] : [];
    });
  }, [query, pages]);

  // Pin this ordered selection for the run. Every individual save still
  // checks the original bytes and rejects edits made by a second tab.
  const pending = useMemo(() => {
    const chapter = library.find((s) => s.shelfId === current.shelfId)?.chapters
      .find((c) => c.pieces.some((p) => p.id === current.id));
    if (!chapter) return [];
    const records = new Map(pieces.map((p) => [p.id, p]));
    return chapter.pieces.flatMap(({ id }, i) => {
      const page = records.get(id);
      if (!page?.sourceDigest || (throughOnly && !allowed.has(id)) ||
          page.pageText?.digest === page.sourceDigest) return [];
      return [{ page, number: i + 1 }];
    });
  }, [library, pieces, current.id, current.shelfId, throughOnly, allowed]);
  const chapterAvailable = pending.some(({ page }) => page.id !== current.id);
  const chapterButton = useRef<HTMLButtonElement>(null);
  const chapterRun = useRef(false);
  useLayoutEffect(() => {
    const input = field.current;
    const panel = input?.closest('[role="dialog"]');
    const feedback = recognitionFeedback.current;
    if (!input || !panel || !feedback) return;
    // A rotation or text zoom can hide the focused field without firing
    // focus again. Language names can wrap after the job already started.
    const observer = new ResizeObserver(() => {
      if (document.activeElement === input) input.scrollIntoView({ block: "nearest" });
      revealFeedback(cancelButton.current ?? recognizeButton.current, feedback);
      revealFeedback(chapterButton.current, feedback);
    });
    observer.observe(panel);
    observer.observe(input);
    observer.observe(feedback);
    return () => observer.disconnect();
  }, []);
  const restoreChapterFocus = useRef(false);
  useLayoutEffect(() => {
    if (!chapterRun.current) return;
    if (phase === "running") {
      cancelButton.current?.focus();
      revealFeedback(cancelButton.current, recognitionFeedback.current);
    }
    if (phase === "idle" && restoreChapterFocus.current) {
      const retry = chapterButton.current ?? recognizeButton.current;
      (retry ?? field.current)?.focus();
      revealFeedback(retry, recognitionFeedback.current);
      restoreChapterFocus.current = false;
    }
  }, [phase]);

  async function recognize(wholeChapter = false) {
    if (active.current || (model && !model.label)) return;
    const task = new AbortController();
    active.current = task;
    chapterRun.current = wholeChapter;
    setFailure("");
    setPhase("running");
    setStatus("Starting recognition…");
    let saved = 0;
    let empty = 0;
    let position = 0;
    const selection = wholeChapter ? pending : [{ page: current, number: 0 }];
    const summary = () => saved + " saved" + (empty ? ", " + empty + " without text" : "") + ".";
    try {
      for (const { page, number } of selection) {
        task.signal.throwIfAborted();
        position = number;
        try {
          await recognizePage(page, task.signal, (message) => {
            if (!task.signal.aborted)
              setStatus(wholeChapter ? (saved + empty + 1) + " of " + selection.length + " · " + message : message);
          }, model?.file);
          saved++;
        } catch (error) {
          if (!wholeChapter || !(error instanceof NoTextFound)) throw error;
          empty++;
        }
      }
      if (document.activeElement === cancelButton.current) field.current?.focus();
      setStatus(wholeChapter ? "Chapter finished. " + summary() : "Recognition finished.");
    } catch (error) {
      if (task.signal.aborted) {
        restoreChapterFocus.current = wholeChapter && document.activeElement === cancelButton.current;
        setStatus("Recognition cancelled." + (wholeChapter ? " " + summary() : ""));
      } else {
        focusProblem.current = document.activeElement === cancelButton.current;
        setFailure((wholeChapter ? "Stopped at page " + position + ". " + summary() + " " : "") + recognitionMessage(error));
        setStatus("");
      }
    } finally {
      if (active.current === task) {
        active.current = null;
        setPhase("idle");
      }
    }
  }

  return (
    <>
      <Dialog.Description>
        Search saved PDF text and OCR across the library. Recognition runs on this device
        and can miss or misread words.
      </Dialog.Description>
      <label>
        Find words or a phrase
        <input
          ref={field}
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
      <label className="vt-search-scope">
        <input
          type="checkbox"
          disabled={busy}
          checked={throughOnly}
          onChange={(event) => {
            setThroughOnly(event.target.checked);
            setPreview(null);
            setLimit(batch);
          }}
        />
        Only pages read in this series through here
      </label>
      {(!source || chapterAvailable) && (
        <details ref={attachChooser} className="vt-model">
          <summary>
            OCR language · {model ? model.label ?? (model.invalid ? "Check file" : "Checking…") : "English"}
          </summary>
          <p id={modelHint}>
            English is included. For French or Spanish, choose the uncompressed
            fra.traineddata or spa.traineddata file from tessdata_fast 4.1.0.
            The file stays on this device. Closing search resets the choice to English.
          </p>
          <label>
            Local language model
            <input
              ref={modelInput}
              type="file"
              accept=".traineddata"
              disabled={busy}
              aria-describedby={modelHint + " " + modelStatus}
              aria-invalid={model?.invalid}
              onChange={(event) => void selectModel(event.currentTarget.files?.[0])}
            />
          </label>
          <p id={modelStatus} ref={modelFeedback} role="status">
            {model && (model.invalid
              ? "Unrecognized OCR model. Try another file."
              : model.label ? model.label + " model verified." : "Checking language file…")}
          </p>
          {model && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (modelInput.current) {
                  modelInput.current.value = "";
                  modelInput.current.focus();
                }
                void selectModel();
              }}
            >
              Use English
            </button>
          )}
        </details>
      )}
      {failure && <p ref={problem} role="alert" tabIndex={-1}>{failure}</p>}
      <div className="vn-row">
        <span>{source ? "This page · " + source.toUpperCase() : "No text on this page"}</span>
        {busy ? (
          <button
            ref={cancelButton}
            type="button"
            aria-disabled={phase === "stopping"}
            onClick={() => {
              if (phase === "stopping") return;
              active.current?.abort();
              setPhase("stopping");
              setStatus("Stopping recognition…");
            }}
          >
            Cancel recognition
          </button>
        ) : (
          !source && (
            <button ref={recognizeButton} type="button" className="vn-primary" disabled={!!model && !model.label} onClick={() => void recognize()}>
              Recognize this page
            </button>
          )
        )}
      </div>
      <div>
        <div ref={recognitionFeedback} role="status" aria-atomic="true">{status}</div>
        {!busy && chapterAvailable && (
          <button type="button" ref={chapterButton} disabled={!!model && !model.label}
            onClick={() => void recognize(true)}>
            Recognize {pending.length} {pending.length === 1 ? "page" : "pages"} in this chapter
          </button>
        )}
        <p role="status" aria-atomic="true">
          {results
            ? (results.length === 1 ? "1 matching page" : results.length + " matching pages") +
              " · "
            : ""}
          {pages.length} {pages.length === 1 ? "page" : "pages"} indexed
        </p>
      </div>
      {!results && (
        <details className="vt-subjects" onToggle={(e) => setShowSubjects(e.currentTarget.open)}>
          <summary>Notebook subjects</summary>
          <p>
            Only tags from this page and earlier pages marked read in this series. Open notes
            individually to see your own text.
          </p>
          {showSubjects && (
            <NotebookSubjects allowed={allowed} visibleId={visibleId} onJump={onJump} />
          )}
        </details>
      )}
      {results && (
        <ol aria-label="Search results">
          {results.slice(0, limit).map(({ id, label, source, hit }, position) => {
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
                    ref={position === limit - batch ? firstNew : undefined}
                    aria-expanded={expanded}
                    aria-label={(expanded ? "Hide" : "Preview") + " highlights on " + label}
                    onClick={() => setPreview(expanded ? null : id)}
                  >
                    {expanded ? "Hide" : "Preview"} highlights
                  </button>
                  {expanded && <HighlightPreview id={id} label={label} boxes={hit.boxes} />}
                  <button
                    type="button"
                    aria-label={"Open page · " + label}
                    onClick={() => onJump(id)}
                  >
                    Open page
                  </button>
                </div>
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
          className="vn-sheet vt-search scroll-py-1"
          onFocusCapture={revealDialogFocus}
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
