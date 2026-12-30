import * as Dialog from "@radix-ui/react-dialog";
import { sidePanelFocus } from "./dialog-focus";
import { ScanText, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pieceObjectUrl, useCabinet, UNSORTED_ID, type Piece } from "@/lib/cabinet-store";
import { buildLibrary } from "@/lib/library";
import { chapterRecognizer, identifyModel, NoPageTextError, recognizePage } from "@/lib/local-ocr";
import type { TextBox } from "@/lib/page-text";
import { createPageTextIndexer, pageMatcher } from "@/lib/page-text-search";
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

// Observe the sheet for rotation and its description for text zoom.
// HighlightPreview manages its own scroll position for the selected word.
function watchSearchLayout(description: HTMLParagraphElement | null) {
  const sheet = description?.closest('[role="dialog"]');
  if (!description || !sheet) return;
  const observer = new ResizeObserver(() => {
    const active = document.activeElement;
    if (active && sheet.contains(active) && !active.matches('[role="listbox"]'))
      active.scrollIntoView({ block: active.hasAttribute("data-ocr-feedback") ? "start" : "nearest" });
  });
  observer.observe(sheet);
  observer.observe(description);
  return () => observer.disconnect();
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
  const [chapterRun, setChapterRun] = useState(false);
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
  const chapterHint = useId();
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
  const chapterResult = chapterRun && !busy ? status : "";
  // Show the outcome beside the field that kept or regained focus. Do
  // not move the dialog if the reader has already tabbed elsewhere.
  useLayoutEffect(() => {
    const input = model?.invalid ? modelInput.current : chapterResult ? field.current : null;
    if (input && document.activeElement === input) input.scrollIntoView({ block: "start" });
  }, [chapterResult, model?.invalid]);
  const cancelButton = useRef<HTMLButtonElement>(null);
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
  const byId = useMemo(() => new Map(pieces.map((piece) => [piece.id, piece])), [pieces]);
  const indexPage = useMemo(createPageTextIndexer, []);
  const pages = useMemo(() => {
    return library.flatMap((series) =>
      series.chapters.flatMap((chapter) =>
        chapter.pieces.flatMap(({ id }, i) => {
          if (throughOnly && !allowed.has(id)) return [];
          const piece = byId.get(id);
          const index = piece && indexPage(piece);
          if (!index) return [];
          return [{ id, label: series.name + " · " + chapter.label + " · p. " + (i + 1), index }];
        }),
      ),
    );
  }, [byId, indexPage, library, throughOnly, allowed]);
  const source = pages.find((page) => page.id === current.id)?.index.source;
  const results = useMemo(() => {
    const find = pageMatcher(query);
    if (!find) return null;
    return pages.flatMap(({ id, label, index }) => {
      const hit = find(index);
      return hit ? [{ id, label, source: index.source, hit }] : [];
    });
  }, [query, pages]);

  const recognizeButton = useRef<HTMLButtonElement>(null);
  const recognitionFeedback = useRef<HTMLDivElement>(null);
  // Identify the active chapter by page, even for same-number editions.
  const targets = useMemo(() => {
    const chapter = library.find((series) => series.shelfId === current.shelfId)
      ?.chapters.find((item) => item.pieces.some(({ id }) => id === current.id));
    if (!chapter || chapter.pieces.length < 2) return [];
    return chapter.pieces.flatMap(({ id }, i) => {
      const piece = byId.get(id);
      if (!piece?.sourceDigest || piece.pageText || (throughOnly && !allowed.has(id))) return [];
      return [{ piece, number: i + 1 }];
    });
  }, [byId, library, current.shelfId, current.id, throughOnly, allowed]);
  const offerChapter = targets.some(({ piece }) => piece.id !== current.id);
  const chapterButton = useRef<HTMLButtonElement>(null);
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
  const focusCancel = useRef(false);
  useLayoutEffect(() => {
    const cancel = cancelButton.current;
    if (busy && focusCancel.current) cancel?.focus();
    focusCancel.current = false;
    // A control can move on cancellation even if the message height stays the same.
    revealFeedback(cancelButton.current ?? recognizeButton.current, recognitionFeedback.current);
  }, [busy, phase, source, offerChapter]);

  async function recognize(chapter = false) {
    if (active.current || (model && !model.label)) return;
    const task = new AbortController();
    active.current = task;
    focusCancel.current = chapter;
    setChapterRun(chapter);
    setFailure("");
    setPhase("running");
    setStatus("Starting recognition…");
    const session = chapter ? chapterRecognizer() : undefined;
    if (session) task.signal.addEventListener("abort", session.close, { once: true });
    let saved = 0;
    let empty = 0;
    let at = 0;
    const summary = () => saved + (saved === 1 ? " page saved." : " pages saved.") +
      (empty ? " No text found on " + empty + (empty === 1 ? " page." : " pages.") : "");
    try {
      // Keep this snapshot through all commits. savePageText checks for peer edits.
      const plan = chapter ? targets : [{ piece: current, number: 0 }];
      for (const [index, { piece, number }] of plan.entries()) {
        task.signal.throwIfAborted();
        at = number;
        const prefix = chapter ? "Page " + number + " (" + (index + 1) + " of " + plan.length + ") · " : "";
        try {
          await recognizePage(piece, task.signal, (message) => {
            if (task.signal.aborted) return;
            // Announce a single recognition milestone per page in chapter mode.
            setStatus(prefix + (chapter && message.startsWith("Recognizing text") ? "Recognizing text" : message));
          }, model?.file, session);
          saved++;
        } catch (error) {
          if (!chapter || !(error instanceof NoPageTextError)) throw error;
          empty++;
        }
      }
      // An abort that arrives after the final commit cannot undo saved text.
      if (document.activeElement === cancelButton.current) field.current?.focus();
      setStatus(chapter ? "Chapter recognition finished. " + summary() : "Recognition finished.");
    } catch (error) {
      if (task.signal.aborted) {
        if (chapter && document.activeElement === cancelButton.current) field.current?.focus();
        setStatus("Recognition cancelled." + (chapter ? " " + summary() : ""));
      } else {
        focusProblem.current = document.activeElement === cancelButton.current;
        setFailure((chapter ? "Stopped on page " + at + ". " + summary() + " " : "") + recognitionMessage(error));
        setStatus("");
      }
    } finally {
      if (session) task.signal.removeEventListener("abort", session.close);
      session?.close();
      if (active.current === task) {
        active.current = null;
        setPhase("idle");
      }
    }
  }

  return (
    <>
      <Dialog.Description ref={watchSearchLayout}>
        Search saved PDF text and OCR across the library. Recognition runs on this device
        and can miss or misread words.
      </Dialog.Description>
      <div>
        <label>
          Find words or a phrase
          <input
            ref={field}
            data-ocr-feedback={chapterResult ? "" : undefined}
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
        <p role="status" className="vt-chapter-result">{chapterResult}</p>
      </div>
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
      {(!source || offerChapter) && (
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
              data-ocr-feedback={model?.invalid ? "" : undefined}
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
            data-ocr-feedback=""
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
      <div ref={recognitionFeedback} role="status" aria-atomic="true">{chapterResult ? "" : status}</div>
      {!busy && offerChapter && (
        <details className="vt-model">
          <summary>Recognize chapter text</summary>
          <p id={chapterHint}>
            {model && !model.label
              ? model.invalid ? "Choose a verified language file or use English." : "Checking the language file…"
              : "Process " + targets.length + (targets.length === 1 ? " page" : " pages") +
                " in this chapter" + (throughOnly ? " within your reading limit" : "") +
                " using " + (model?.label ?? "English") + "."}{" "}
            Pages with saved text or no checksum are skipped. Closing search cancels
            the remaining pages. Completed pages stay saved.
          </p>
          <button
            type="button"
            ref={chapterButton}
            aria-describedby={chapterHint}
            disabled={!!model && !model.label}
            onClick={() => void recognize(true)}
          >
            Start chapter recognition
          </button>
        </details>
      )}
      <p role="status" aria-atomic="true">
        {results
          ? (results.length === 1 ? "1 matching page" : results.length + " matching pages") +
            " · "
          : ""}
        {pages.length} {pages.length === 1 ? "page" : "pages"} indexed
      </p>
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
          {...sidePanelFocus}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.querySelector<HTMLInputElement>(".vt-search input")?.focus();
          }}
          onKeyDown={(event) => event.stopPropagation()}
          onPaste={(event) => event.stopPropagation()}
        >
          <div className="vn-row">
            <Dialog.Title>Search page text</Dialog.Title>
            <Dialog.Close className="grid size-[44px] shrink-0 place-items-center" aria-label="Close text search">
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
