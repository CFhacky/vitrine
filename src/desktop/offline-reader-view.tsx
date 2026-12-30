import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createOfflineReader } from "./offline-reader";
import { createOfflineRenderer } from "./offline-renderer";

type Reader = ReturnType<typeof createOfflineReader>;
type Props = {
  pages: Parameters<typeof createOfflineReader>[0]["pages"];
  read: Parameters<typeof createOfflineRenderer>[1];
  initialOrdinal?: number;
  progressUnavailable?: boolean;
  trial?: boolean;
  onShown?: (ordinal: number) => Promise<boolean>;
  onClose: () => void;
};

// Match the host's one-based order before allowing any page read. A
// corrupt position or source flag must never become a navigation target.
function pageListIssue(pages: Props["pages"]) {
  const invalid = "Invalid page list. Check the library and reopen the book.";
  if (!Array.isArray(pages)) return invalid;
  if (!pages.length) return "No pages in this book. Add pages and reopen the book.";
  let chapter = 0;
  let page = 0;
  for (const item of pages) {
    if (!item || typeof item.requiresSource !== "boolean") return invalid;
    if (item.chapter === chapter + 1) {
      chapter++;
      page = 0;
    }
    page++;
    if (!chapter || item.chapter !== chapter || item.page !== page) return invalid;
  }
  return "";
}

const controls = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } as const;
const control = { minHeight: 44, paddingInline: 10, font: "inherit" };
const gap = (count: number) =>
  count ? " Skipped " + count + (count === 1 ? " linked page." : " linked pages.") : "";

// The embedding caller owns the host session. The view owns the renderer
// and receives only page positions and a cancellable blob reader.
export function OfflineReaderView({
  pages,
  read,
  initialOrdinal = 1,
  progressUnavailable = false,
  trial = false,
  onShown,
  onClose,
}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const fitButton = useRef<HTMLButtonElement>(null);
  const [fitWidth, setFitWidth] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const warning = useRef<HTMLParagraphElement>(null);
  const region = useRef<HTMLElement>(null);
  const active = useRef<Reader | null>(null);
  // Keep requested position independent of the editable page-number field.
  const cursor = useRef(1);
  const fieldRevision = useRef(0);
  const confirmation = useRef(0);
  const [saveFailed, setSaveFailed] = useState(false);
  const [closed, setClosed] = useState(false);
  const [ordinal, setOrdinal] = useState("1");
  const [position, setPosition] = useState("");
  const [message, setMessage] = useState("");
  const [state, setState] = useState<"shown" | "unavailable" | "offline">("offline");
  const retry = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const statusId = useId();
  const [loading, setLoading] = useState(false);
  const issue = useMemo(() => pageListIssue(pages), [pages]);

  const navigate = useCallback(
    async (action: number | "next" | "previous" | "retry") => {
      const reader = active.current;
      if (!reader) return;
      if (warning.current && document.activeElement === warning.current)
        region.current?.focus({ preventScroll: true });
      const atRequest = fieldRevision.current;
      if (typeof action === "number") cursor.current = action;
      const result = await (typeof action === "number"
        ? reader.goTo(action)
        : action === "retry"
          ? reader.retry()
          : reader.turn(action === "next" ? 1 : -1));
      if (active.current !== reader || result.status === "superseded") return;
      if (result.status === "boundary") {
        setMessage(
          (action === "next" ? "End" : "Beginning") + " of offline pages." + gap(result.skipped),
        );
        return;
      }
      setLoading(false);
      // A slow read can finish while the next destination is being typed.
      if (fieldRevision.current === atRequest) setOrdinal(String(result.ordinal));
      setPosition("Chapter " + result.chapter + " · Page " + result.page);
      if (
        result.status !== "unavailable" &&
        retry.current &&
        document.activeElement === retry.current
      )
        region.current?.focus();
      // Keep focus inside the preview while the fit control unmounts.
      if (result.status !== "shown" && fitButton.current === document.activeElement)
        viewport.current?.focus({ preventScroll: true });
      setState(result.status);
      if (result.status === "shown" && onShown && !progressUnavailable) {
        const token = ++confirmation.current;
        const report = (ok: boolean) => {
          if (reader === active.current && token === confirmation.current)
            setSaveFailed(ok !== true);
        };
        // The host bridge may fail before returning its promise. Never
        // forward the error (which can include paths) to the renderer.
        try {
          void onShown(result.ordinal).then(report, () => report(false));
        } catch {
          report(false);
        }
      }
      setMessage(gap(result.skipped));
    },
    [onShown, progressUnavailable],
  );

  const notice =
    state === "offline" && position
      ? "Source required. Reconnect the source and reopen the book."
      : state === "unavailable"
        ? "Page unavailable. Check the local copy and retry."
        : "";

  // Rewrapping the toolbar can push the focused control or the entire
  // page offscreen. Reveal it without resetting the reader's pan.
  function revealFocus() {
    const focus = document.activeElement;
    const section = region.current;
    if (!focus || !section?.contains(focus) || help.current?.open) return;
    (focus === section ? viewport.current : focus)?.scrollIntoView({ block: "nearest" });
  }

  useLayoutEffect(() => {
    // At large text sizes the page can start below the viewport. Keep
    // focused controls in view if the user moved focus while waiting.
    const area = viewport.current;
    if (loading || !area) return;
    if (state !== "shown") {
      if (document.activeElement === area) (retry.current ?? region.current)?.focus();
      if (document.activeElement === retry.current)
        retry.current?.scrollIntoView({ block: "nearest" });
      // There is no image to scroll to on a disconnected page. Keep the
      // notice visible on reflow without scrolling away from Retry or Go.
      const text = status.current;
      if (!text || document.activeElement !== region.current) return;
      const reveal = () => {
        if (document.activeElement === region.current) text.scrollIntoView({ block: "start" });
      };
      reveal();
      const observer = new ResizeObserver(reveal);
      observer.observe(text);
      return () => observer.disconnect();
    }
    area.scrollTop = 0;
    revealFocus();
    const observer = new ResizeObserver(revealFocus);
    if (region.current) observer.observe(region.current);
    return () => observer.disconnect();
  }, [loading, state, position, fitWidth, closed]);

  useEffect(() => {
    if (closed || !canvas.current) return;
    const renderer = createOfflineRenderer(canvas.current, read);
    // Boundary turns preserve the current request. Only a real paint
    // starts loading, so another key at the edge cannot clear it early.
    const reader = createOfflineReader(
      { pages, close() {} },
      {
        ...renderer,
        show(ordinal) {
          cursor.current = ordinal;
          setLoading(true);
          return renderer.show(ordinal);
        },
      },
    );
    active.current = reader;
    void navigate(
      Number.isSafeInteger(initialOrdinal) && initialOrdinal >= 1 && initialOrdinal <= pages.length
        ? initialOrdinal
        : 1,
    );
    // The standalone window opens on the document body. Give the first
    // keystroke to the reader, with the recovery notice first when present.
    if (document.activeElement === document.body) {
      (warning.current ?? region.current)?.focus({ preventScroll: true });
      warning.current?.scrollIntoView({ block: "start" });
    }
    return () => {
      active.current = null;
      reader.close();
    };
  }, [closed, initialOrdinal, navigate, pages, read]);

  function chapter(direction: -1 | 1) {
    const current = pages[cursor.current - 1];
    if (!current) return;
    const index = pages.findIndex((page) => page.chapter === current.chapter + direction);
    if (index < 0) {
      setMessage(direction > 0 ? "Last chapter." : "First chapter.");
      return;
    }
    // A direct chapter jump must surface a linked first page, just like Go.
    void navigate(index + 1);
  }

  function close() {
    active.current?.close();
    active.current = null;
    setClosed(true);
    onClose();
  }

  if (closed) return <p role="status">Preview closed.</p>;
  return (
    <section
      aria-label="Offline preview"
      ref={region}
      tabIndex={0}
      style={{ overflowWrap: "anywhere", padding: 12, color: "#faf6ed", background: "#17181a" }}
      onKeyDown={(event) => {
        if (event.altKey || event.metaKey || event.ctrlKey) return;
        if (event.key === "?" && !issue && !(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          if (!event.repeat) help.current?.showModal();
          return;
        }
        if (event.shiftKey) {
          if (
            fitWidth &&
            !(event.target instanceof HTMLInputElement) &&
            (event.key === "ArrowDown" || event.key === "ArrowUp")
          ) {
            event.preventDefault();
            viewport.current?.scrollBy(0, event.key === "ArrowDown" ? 96 : -96);
          }
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          close();
          return;
        }
        if (issue || event.target instanceof HTMLInputElement) return;
        if (event.key === "Home") void navigate(1);
        else if (event.key === "End") void navigate(pages.length);
        else if (event.key === "[") chapter(-1);
        else if (event.key === "]") chapter(1);
        else if (event.key === "PageUp" || event.key === "ArrowUp") void navigate("previous");
        else if (event.key === "PageDown" || event.key === "ArrowDown") void navigate("next");
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
          void navigate((event.key === "ArrowLeft") === rtl ? "next" : "previous");
        } else return;
        event.preventDefault();
      }}
    >
      <div style={controls}>
        <strong style={{ marginRight: "auto" }}>
          {trial ? "Local reading trial" : "Temporary preview"}
        </strong>
        <button style={control} type="button" onClick={close} aria-keyshortcuts="Escape">
          Close preview
        </button>
        {!issue && (
          <button
            type="button"
            style={control}
            aria-haspopup="dialog"
            aria-keyshortcuts="?"
            onClick={() => help.current?.showModal()}
          >
            Keyboard help (?)
          </button>
        )}
      </div>
      {issue ? (
        <p role="status">{issue}</p>
      ) : (
        <>
          {progressUnavailable ? (
            <p role="alert" ref={warning} tabIndex={-1} style={{ scrollMarginBlock: 8 }}>
              Saved position unavailable. Reading without saving progress.
            </p>
          ) : saveFailed ? (
            <p role="alert">
              Progress could not be saved. Reopen the preview to check the saved position.
            </p>
          ) : null}
          <dialog
            ref={help}
            aria-label="Keyboard help"
            onClose={(event) => {
              // A pending read can replace Fit or Retry while the modal is
              // open. Some engines leave focus on the hidden Close button
              // briefly before dropping it to the body.
              if (event.currentTarget.open) return;
              const target = document.activeElement;
              if (
                target === document.body ||
                event.currentTarget.contains(target) ||
                (target === viewport.current && state !== "shown")
              ) {
                const fallback = state === "shown" ? viewport.current : region.current;
                (retry.current ?? fallback)?.focus();
              }
              if (state === "shown") revealFocus();
            }}
            style={{
              maxWidth: "min(34rem, 92vw)",
              maxHeight: "80vh",
              color: "inherit",
              background: "#17181a",
              overflow: "auto",
              overscrollBehavior: "contain",
              boxSizing: "border-box",
              padding: 12,
            }}
            onKeyDown={(event) => {
              // Leave scrolling and Escape to the native dialog.
              event.stopPropagation();
            }}
          >
            <div style={controls}>
              <strong style={{ marginRight: "auto" }}>Keyboard help</strong>
              <button
                style={control}
                type="button"
                aria-keyshortcuts="Escape"
                onClick={() => help.current?.close()}
              >
                Close help
              </button>
            </div>
            <ul style={{ paddingInlineStart: "1em" }}>
              <li>
                {!trial
                  ? "Closing this temporary preview discards your position."
                  : progressUnavailable
                    ? "Keep this trial. To save progress again, try a fresh trial from your verified backup."
                    : saveFailed
                      ? "Close any other readers and reopen this trial to check your last saved position."
                      : "This device saves your position in this trial. Reopen the same trial to continue."}
              </li>
              <li>Use Up or Page Up for the previous page and Down or Page Down for the next.</li>
              <li>Left and Right turn pages in the reading direction.</li>
              <li>Use [ and ] for the previous and next chapters.</li>
              <li>Home and End jump to the first and last pages.</li>
              <li>In Fit width, hold Shift and press Up or Down to pan.</li>
              <li>In Page number, enter a number and press Enter to jump.</li>
              <li>Press Escape to close help. Press it again to close the preview.</li>
            </ul>
          </dialog>
          <form
            style={controls}
            onSubmit={(event) => {
              event.preventDefault();
              const value = Number(ordinal);
              if (!Number.isSafeInteger(value) || value < 1 || value > pages.length) return;
              region.current?.focus({ preventScroll: true });
              void navigate(value);
            }}
          >
            <button style={control} type="button" aria-keyshortcuts="[" onClick={() => chapter(-1)}>
              Previous chapter
            </button>
            <button style={control} type="button" onClick={() => navigate("previous")}>
              Previous page
            </button>
            <button style={control} type="button" onClick={() => navigate("next")}>
              Next page
            </button>
            <button style={control} type="button" aria-keyshortcuts="]" onClick={() => chapter(1)}>
              Next chapter
            </button>
            <label style={{ maxWidth: "100%" }}>
              Page number{" "}
              <input
                type="number"
                min={1}
                max={pages.length}
                required
                value={ordinal}
                onChange={(event) => {
                  fieldRevision.current++;
                  setOrdinal(event.target.value);
                }}
                style={{
                  ...control,
                  width: "6em",
                  maxWidth: "100%",
                  boxSizing: "border-box",
                  color: "#17181a",
                  background: "#fff",
                }}
              />
            </label>
            <span>of {pages.length}</span>
            <button style={control} type="submit">
              Go
            </button>
          </form>
          <p id={statusId} ref={status} role="status" aria-atomic="true">
            {loading
              ? "Loading page…"
              : [position, notice, message.trim()].filter(Boolean).join(" ")}
          </p>
          {state === "unavailable" && (
            <button
              type="button"
              ref={retry}
              style={control}
              aria-describedby={statusId}
              aria-disabled={loading}
              onClick={() => {
                if (!loading) void navigate("retry");
              }}
            >
              Retry page
            </button>
          )}
          {state === "shown" && (
            <div style={controls}>
              <button
                type="button"
                ref={fitButton}
                style={control}
                onClick={() => {
                  setFitWidth(!fitWidth);
                  viewport.current?.focus({ preventScroll: true });
                }}
              >
                {fitWidth ? "Fit page" : "Fit width"}
              </button>
              {fitWidth && <span>Scroll or use Shift + ↑ / ↓ to pan.</span>}
            </div>
          )}
          <div
            ref={viewport}
            role="group"
            aria-label="Page viewport"
            aria-describedby={statusId}
            tabIndex={state === "shown" ? 0 : -1}
            style={{ maxHeight: "70vh", overflow: "auto" }}
          >
            <canvas
              ref={canvas}
              role="img"
              aria-hidden={loading || state !== "shown"}
              aria-label={position || "Page preview"}
              style={{
                display: state === "shown" && !loading ? "block" : "none",
                width: fitWidth ? "100%" : "auto",
                height: "auto",
                maxWidth: "100%",
                maxHeight: fitWidth ? "none" : "70vh",
                margin: "auto",
                objectFit: "contain",
              }}
            />
          </div>
        </>
      )}
    </section>
  );
}
