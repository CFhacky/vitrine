import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowDown, ArrowUp, ListOrdered, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { Chapter, Series } from "@/lib/library";
import { PROGRESS_KEY } from "@/lib/progress";
import { withImportAccess } from "@/lib/restore-recovery";
import {
  readListProgress,
  readingListRows,
  readingSlot,
  saveReadingList,
  type ReadingSlot,
} from "@/lib/read-later";
import { Button } from "./button";
import "./read-later.css";

type Props = {
  series: Series[];
  selected: ReadonlySet<string>;
  visibleId: (id: string) => string;
  onRead: (chapter: Chapter, list: string[]) => void;
};

export function ReadLater(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        data-library-anchor="read-later"
        className="vs-trigger"
        aria-label="Read later"
        title="Read later"
      >
        <ListOrdered size={19} />
        <span>Read later</span>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <Dialog.Content onFocusCapture={revealDialogFocus}
          className="vl-dialog"
          onKeyDown={(e) => e.stopPropagation()}
          onPaste={(e) => e.stopPropagation()}
        >
          <header>
            <Dialog.Title className="vt-heading">Read later</Dialog.Title>
            <Dialog.Close aria-label="Close reading list">
              <X size={22} />
            </Dialog.Close>
          </header>
          <Dialog.Description>
            Queue chapters already on this device. Reading follows your list across series. Only
            saved pages are available.
          </Dialog.Description>
          <List
            {...props}
            onRead={(chapter, list) => {
              setOpen(false);
              props.onRead(chapter, list);
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function List({ series, selected, visibleId, onRead }: Props) {
  const [items, setItems] = useState<ReadingSlot[] | null>(() => {
    try {
      return readListProgress(localStorage.getItem(PROGRESS_KEY)).readLater ?? [];
    } catch {
      return null;
    }
  });
  const [shelf, setShelf] = useState(series[0]?.shelfId);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const list = useRef<HTMLOListElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const pending = useRef<{ button: HTMLButtonElement; row: number } | null>(null);
  useLayoutEffect(() => {
    if (busy || !pending.current) return;
    const { button, row } = pending.current;
    pending.current = null;
    // Disabling a focused button during the write can drop focus to the body.
    // Leave focus alone if the user navigated elsewhere while waiting.
    const focused = document.activeElement;
    if (
      focused !== document.body &&
      focused !== list.current?.closest(".vl-dialog") &&
      focused !== button
    )
      return;
    if (button.isConnected && !button.disabled) {
      button.focus();
      return;
    }
    const rows = list.current?.children;
    const target = rows?.[Math.min(row, rows.length - 1)];
    const reverse = button.isConnected
      ? button.closest("li")?.querySelector<HTMLButtonElement>("[data-move]:enabled")
      : null;
    (
      reverse ??
      target?.querySelector<HTMLButtonElement>(".vl-open:enabled, [data-move]:enabled") ??
      picker.current
    )?.focus();
  }, [busy, items]);
  if (!items)
    return (
      <p role="alert">Cannot read the list. Check browser storage or restore a trusted backup.</p>
    );
  const rows = readingListRows(items, series, visibleId);
  const available = rows.flatMap((row) => row.current?.chapter.key ?? []);
  const listed = new Set(available);
  const active = series.find((s) => s.shelfId === shelf) ?? series[0];
  const choices = active?.chapters.filter((ch) => !listed.has(ch.key)) ?? [];
  const chapter = choices.find((ch) => ch.key === choice) ?? choices[0];
  const bulk = selected.size
    ? series.flatMap((s) =>
        s.chapters
          .filter((ch) => selected.has(ch.key) && !listed.has(ch.key))
          .map((ch) => readingSlot(s, ch)),
      )
    : [];

  async function save(after: ReadingSlot[], message: string, row: number) {
    if (busy || !items) return;
    const before = items;
    if (document.activeElement instanceof HTMLButtonElement) {
      pending.current = { button: document.activeElement, row };
    }
    setBusy(true);
    try {
      // Firefox can report a rejected Web Locks callback as a page error
      // even when the outer request handles it. Return the conflict instead.
      const failure = await withImportAccess(() =>
        navigator.locks.request("vitrine-read-later", () => {
          try {
            saveReadingList(localStorage, PROGRESS_KEY, before, after);
          } catch (error) {
            return { error };
          }
        }),
      );
      if (failure) throw failure.error;
      setItems(after);
      setStatus(message);
    } catch (error) {
      setStatus(
        error instanceof Error &&
          !(error instanceof SyntaxError) &&
          !(error instanceof DOMException)
          ? error.message
          : "Could not save. Check browser storage and reopen the list.",
      );
    } finally {
      setBusy(false);
    }
  }
  function move(index: number, offset: number) {
    if (!items) return;
    const after = [...items];
    after.splice(index + offset, 0, ...after.splice(index, 1));
    void save(after, "Moved to position " + (index + offset + 1) + ".", index + offset);
  }

  return (
    <>
      <div className="vl-picker">
        <label>
          Series
          <select
            ref={picker}
            value={active?.shelfId}
            onChange={(e) => {
              setShelf(e.target.value);
              setChoice("");
            }}
          >
            {series.map((s) => (
              <option key={s.shelfId} value={s.shelfId}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Chapter
          <select
            value={chapter?.key ?? ""}
            disabled={!chapter}
            onChange={(e) => setChoice(e.target.value)}
          >
            {!chapter && <option value="">All queued</option>}
            {choices.map((ch) => (
              <option key={ch.key} value={ch.key}>
                {ch.label} · {ch.pieces.length} pages
              </option>
            ))}
          </select>
        </label>
        <Button
          disabled={!chapter || busy}
          onClick={() =>
            void save(
              [...items, readingSlot(active, chapter)],
              "Added " + chapter.label + ".",
              items.length,
            )
          }
        >
          Add chapter
        </Button>
      </div>
      {bulk.length > 0 && (
        <Button
          tone="quiet"
          disabled={busy}
          onClick={() => void save([...items, ...bulk], "Added selected chapters.", items.length)}
        >
          Add selected chapters ({bulk.length})
        </Button>
      )}
      <p role="status">{busy ? "Saving…" : status}</p>
      {!rows.length && <p>Choose a chapter above or select several chapters in list view.</p>}
      {available.length !== items.length && (
        <p role="alert">
          A saved page is missing, moved or already represented. Reading skips unavailable entries.
          Remove and add them again after checking the library.
        </p>
      )}
      <ol ref={list}>
        {rows.map(({ entry, current }, index) => {
          const name =
            (current?.series.name ?? entry.series) +
            " · " +
            (current?.chapter.label ?? entry.chapter);
          return (
            <li key={entry.anchor}>
              <button
                className="vl-open"
                disabled={!current || busy}
                onClick={() => current && onRead(current.chapter, available)}
              >
                <strong>
                  {index + 1}. {name}
                </strong>
                <span>
                  {current ? "Read · " + current.chapter.pieces.length + " pages" : "Unavailable"}
                </span>
              </button>
              <div>
                <button
                  disabled={busy || index === 0}
                  data-move=""
                  aria-label={"Move " + name + " up"}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUp size={18} />
                </button>
                <button
                  disabled={busy || index === rows.length - 1}
                  data-move=""
                  aria-label={"Move " + name + " down"}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDown size={18} />
                </button>
                <button
                  disabled={busy}
                  aria-label={"Remove " + name}
                  onClick={() =>
                    void save(
                      items.filter((item) => item !== entry),
                      "Removed from the list. Files kept.",
                      index,
                    )
                  }
                >
                  <X size={18} />
                </button>
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}
