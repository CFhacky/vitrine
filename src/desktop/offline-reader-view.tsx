import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createOfflineReader } from "./offline-reader";
import { createOfflineRenderer } from "./offline-renderer";

type Reader = ReturnType<typeof createOfflineReader>;
type Props = {
  pages: Parameters<typeof createOfflineReader>[0]["pages"];
  read: Parameters<typeof createOfflineRenderer>[1];
  onClose: () => void;
};

const controls = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } as const;
const control = { minHeight: 44, paddingInline: 10, font: "inherit" };
const gap = (count: number) =>
  count ? " Skipped " + count + (count === 1 ? " linked page." : " linked pages.") : "";

// The embedding caller owns the host session. The view owns the renderer
// and receives only page positions and a cancellable blob reader.
export function OfflineReaderView({ pages, read, onClose }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const [size, setSize] = useState("page");
  const region = useRef<HTMLElement>(null);
  const active = useRef<Reader | null>(null);
  // Keep requested position independent of the editable page-number field.
  const cursor = useRef(1);
  const [closed, setClosed] = useState(false);
  const [ordinal, setOrdinal] = useState("1");
  const [position, setPosition] = useState("");
  const [message, setMessage] = useState("");
  const [state, setState] = useState<"shown" | "unavailable" | "offline">("offline");
  const retry = useRef<HTMLButtonElement>(null);
  const [loading, setLoading] = useState(false);

  const navigate = useCallback(async (action: number | "next" | "previous" | "retry") => {
    const reader = active.current;
    if (!reader) return;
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
    setOrdinal(String(result.ordinal));
    setPosition("Chapter " + result.chapter + " · Page " + result.page);
    if (retry.current && document.activeElement === retry.current) region.current?.focus();
    setState(result.status);
    setMessage(gap(result.skipped));
  }, []);

  const notice =
    state === "offline" && position
      ? "Source required. Reconnect the source and reopen the book."
      : state === "unavailable"
        ? "Page unavailable. Check the local copy and retry."
        : "";

  useLayoutEffect(() => {
    // At large text sizes the page can start below the viewport. Keep
    // focused controls in view if the user moved focus while waiting.
    if (loading) return;
    const shown = state === "shown";
    if (shown) viewport.current?.scrollTo(0, 0);
    else if (document.activeElement === viewport.current)
      region.current?.focus({ preventScroll: true });
    const target = shown ? viewport.current : status.current;
    if (!target) return;
    const reveal = () => {
      if (document.activeElement === region.current || document.activeElement === viewport.current)
        target.scrollIntoView({ block: shown ? "nearest" : "start" });
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(target);
    return () => observer.disconnect();
  }, [loading, state, position, size, closed]);

  useEffect(() => {
    if (closed || !pages.length || !canvas.current) return;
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
    void navigate(1);
    return () => {
      active.current = null;
      reader.close();
    };
  }, [closed, navigate, pages, read]);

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
        if (
          event.defaultPrevented ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.target instanceof HTMLSelectElement
        )
          return;
        if (event.shiftKey) {
          if (event.target instanceof HTMLInputElement || loading || state !== "shown") return;
          const x = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
          const y = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
          if (!x && !y) return;
          event.preventDefault();
          viewport.current?.scrollBy(x * 96, y * 96);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          close();
          return;
        }
        if (!pages.length || event.target instanceof HTMLInputElement) return;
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
        <strong style={{ marginRight: "auto" }}>Offline preview</strong>
        <button style={control} type="button" onClick={close}>
          Close preview
        </button>
      </div>
      {!pages.length ? (
        <p role="status">No pages in this book.</p>
      ) : (
        <>
          <p>
            Turn pages with the arrow keys. Use [ and ] to change chapters. Hold Shift with an arrow
            to pan.
          </p>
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
            <label>
              Page number{" "}
              <input
                type="number"
                min={1}
                max={pages.length}
                required
                value={ordinal}
                onChange={(event) => setOrdinal(event.target.value)}
                style={{ ...control, width: "6em", color: "#17181a", background: "#fff" }}
              />
            </label>
            <span>of {pages.length}</span>
            <button style={control} type="submit">
              Go
            </button>
            <label>
              Image size{" "}
              <select
                style={{ ...control, maxWidth: "100%" }}
                value={size}
                onChange={(event) => setSize(event.target.value)}
              >
                <option value="page">Fit page</option>
                <option value="width">Fit width</option>
                <option value="pixels">Preview pixels</option>
              </select>
            </label>
          </form>
          <p ref={status} role="status" aria-atomic="true">
            {loading
              ? "Loading page…"
              : [position, notice, message.trim()].filter(Boolean).join(" ")}
          </p>
          {state === "unavailable" && (
            <button type="button" ref={retry} style={control} onClick={() => navigate("retry")}>
              Retry page
            </button>
          )}
          <div
            ref={viewport}
            role="group"
            aria-label="Page image"
            tabIndex={state === "shown" && !loading ? 0 : -1}
            style={{ overflow: "auto", maxHeight: "70vh" }}
          >
            <canvas
              ref={canvas}
              role="img"
              aria-hidden={loading || state !== "shown"}
              aria-label={position || "Page preview"}
              style={{
                display: state === "shown" && !loading ? "block" : "none",
                width: size === "width" ? "100%" : "auto",
                maxWidth: size === "page" ? "100%" : "none",
                maxHeight: size === "page" ? "70vh" : "none",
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
