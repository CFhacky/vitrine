import * as Dialog from "@radix-ui/react-dialog";
import { revealDialogFocus } from "./dialog-focus";
import { NotebookPen, X } from "lucide-react";
import { useLayoutEffect, useMemo, useState, useRef } from "react";
import { changePageLink, pieceObjectUrl } from "@/lib/cabinet-store";
import type { ReaderIndex } from "./reader";
import { pageTargets } from "@/lib/page-targets";
import {
  notebookMarkdown,
  parseTags,
  readNotes,
  saveNote,
  sameNote,
  type Citation,
  type ReadingNote,
} from "@/lib/notebook";

type Props = {
  indexData: ReaderIndex;
  current: Citation;
  parts: string[];
  bookmarkIds: string[];
  onBookmark: (id: string) => void;
  onJump: (id: string) => void;
};

type Location = Citation & { visibleId: string; label?: string };
type Entry = ReadingNote & Partial<Location>;

const batch = 24;

function searchKey(text: string) {
  return text.trim().normalize("NFKC").toLowerCase();
}

function download(rows: Entry[]) {
  const entries = rows.map((row) =>
    row.label ? { ...row, chapter: row.chapter + " / " + row.label } : row,
  );
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([notebookMarkdown(entries)], {
      type: "text/markdown;charset=utf-8",
    }),
  );
  link.download = "Vitrine-notebook.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function Editor({
  indexData: { library, byId, visibleId },
  current,
  parts,
  bookmarkIds,
  onBookmark,
  onJump,
  close,
  dirty,
}: Props & { close: () => boolean; dirty: { current: boolean } }) {
  const [initial] = useState(() => {
    try {
      return readNotes(localStorage);
    } catch {
      return null;
    }
  });
  const [notes, setNotes] = useState(initial ?? []);
  const [targetId, setTargetId] = useState(
    () => parts.find((id) => notes.some((row) => row.id === id)) ?? parts[0] ?? current.id,
  );
  const saved = notes.find((note) => note.id === targetId);
  const [body, setBody] = useState(saved?.text ?? "");
  const [tags, setTags] = useState(saved?.tags.join(", ") ?? "");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(batch);
  const firstNew = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (limit > batch) firstNew.current?.focus();
  }, [limit]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const { citations, targets, displayed } = useMemo(() => {
    const ids = new Set([...bookmarkIds, ...notes.map((row) => row.id)]);
    const pages = new Map<string, Location>();
    // Only annotated, bookmarked and current pages need a full alias walk.
    const relevant = new Set([...ids].map(visibleId));
    relevant.add(current.id);
    let targets: ReturnType<typeof pageTargets> = [];
    for (const series of library) {
      for (const chapter of series.chapters)
        chapter.pieces.forEach((p, index) => {
          if (!relevant.has(p.id)) return;
          const piece = byId.get(p.id);
          if (!piece) return;
          // A note belongs to its own page ID even when several IDs share
          // one image. Use the visible ID only for navigation and previews.
          const locations = pageTargets(piece).filter((target) => visibleId(target.id) === p.id);
          if (p.id === current.id) targets = locations;
          for (const { id, label } of locations) {
            if (!ids.has(id)) continue;
            pages.set(id, {
              id,
              visibleId: p.id,
              label: locations.length > 1 ? label : undefined,
              series: series.name,
              chapter: chapter.label,
              page: index + 1,
            });
          }
        });
    }
    return { citations: pages, targets, displayed: byId.get(current.id) };
  }, [bookmarkIds, notes, current.id, library, byId, visibleId]);
  const annotated = new Set(notes.map((row) => row.id));
  const rows: Entry[] = notes.map((note) => ({
    ...note,
    ...(citations.get(note.id) ?? { visibleId: undefined, label: undefined }),
  }));
  for (const id of new Set(bookmarkIds)) {
    const ref = citations.get(id);
    if (!annotated.has(id) && ref) rows.push({ ...ref, text: "", tags: [], changed: "" });
  }
  const missingBookmarks = [...new Set(bookmarkIds)].filter(
    (id) => !annotated.has(id) && !citations.has(id),
  );
  const needle = searchKey(query);
  const matches = needle
    ? rows.filter((row) =>
        searchKey([row.series, row.chapter, row.label, row.text, ...row.tags].join(" ")).includes(
          needle,
        ),
      )
    : rows;

  function selectTarget(id: string) {
    if (targetId === id) return;
    if (dirty.current && !window.confirm("Discard unsaved note changes?")) return;
    const note = notes.find((row) => row.id === id);
    dirty.current = false;
    setTargetId(id);
    setBody(note?.text ?? "");
    setTags(note?.tags.join(", ") ?? "");
    setStatus(note ? "Saved note loaded." : "No note here yet.");
  }

  async function link(id: string, unlink: boolean) {
    if (busy || !displayed) return;
    if (dirty.current) {
      setFeedback("Save your draft before changing a link.");
      return;
    }
    const destination = current.series + " · " + current.chapter + " · Page " + current.page;
    const original = notes.find((note) => note.id === id);
    const source = original
      ? original.series + " · " + original.chapter + " · Page " + original.page
      : "Bookmark " + id;
    const question = unlink
      ? "Remove this manual link from " +
        destination +
        "? The original references will be unavailable again."
      : "Link " +
        source +
        " to " +
        destination +
        "? All notes, bookmarks, covers and reading positions for this ID will follow the displayed page." +
        (displayed.originals?.length ? " After splitting, the link follows the top original." : "");
    if (
      !window.confirm(
        question + "\n\nExisting notes stay separate. No text or images will be replaced.",
      )
    )
      return;
    setBusy(true);
    setFeedback("Checking page references…");
    try {
      const latest = readNotes(localStorage);
      if (!sameNote(latest, id, original)) {
        setFeedback("This note has changed. Reopen the notebook and check it before linking.");
        return;
      }
      await changePageLink(displayed, id, unlink);
      if (unlink && targetId === id) selectTarget(parts[0] ?? current.id);
      setFeedback(
        unlink
          ? "Link removed. The original ID is unchanged."
          : "Page linked. Choose its relinked location to edit the note.",
      );
    } catch (error) {
      setFeedback(
        error instanceof Error &&
          !(error instanceof SyntaxError) &&
          !(error instanceof DOMException)
          ? error.message
          : "Could not change this link. Check browser storage and reload.",
      );
    } finally {
      setBusy(false);
    }
  }

  function commit(remove: boolean) {
    if (remove && !window.confirm("Remove this note?")) return;
    const next = remove
      ? null
      : {
          ...current,
          id: targetId,
          text: body.trim(),
          tags: parseTags(tags),
          changed: new Date().toISOString(),
        };
    try {
      setNotes(saveNote(localStorage, targetId, next, saved ?? null));
    } catch {
      setStatus(
        "Could not save. Copy the text before closing and check for edits in other tabs or storage problems.",
      );
      return;
    }
    dirty.current = false;
    setFeedback("");
    setBody(next?.text ?? "");
    setTags(next?.tags.join(", ") ?? "");
    if (next && !bookmarkIds.includes(targetId)) onBookmark(targetId);
    if (remove) editor.current?.focus();
    setStatus(remove ? "Note removed." : "Note saved.");
  }

  return (
    <>
      <Dialog.Description>
        {current.series} · {current.chapter} · Page {current.page}
      </Dialog.Description>
      {initial === null && (
        <p role="alert">Notebook unavailable. Check browser storage or restore a trusted backup.</p>
      )}
      {targets.length > 1 && (
        <div>
          <div className="vn-row" role="group" aria-label="Note location">
            {targets.map(({ id, label }) => {
              const i = parts.indexOf(id);
              const title =
                i < 0
                  ? label
                  : parts.length === 1
                    ? "Page"
                    : parts.length === 2
                      ? i === 0
                        ? "Top"
                        : "Bottom"
                      : "Part " + (i + 1);
              return (
                <button
                  key={id}
                  disabled={busy}
                  aria-pressed={id === targetId}
                  onClick={() => selectTarget(id)}
                  className={id === targetId ? "vn-primary" : undefined}
                >
                  {title}
                  {annotated.has(id) && <span aria-hidden="true"> •</span>}
                </button>
              );
            })}
          </div>
          {parts.length > 1 && (
            <p>
              Original notes stay on their own pages. A whole join note follows the top page after
              splitting.
            </p>
          )}
          {parts.length > 1 &&
            targets.some(
              (target) => target.id === targetId && target.label.includes("/ Relinked page"),
            ) && (
              <p>To remove this link, restore the split originals and open the original page.</p>
            )}
          {displayed?.relinkedIds?.includes(targetId) && (
            <button disabled={busy} onClick={() => link(targetId, true)}>
              Remove manual link
            </button>
          )}
        </div>
      )}
      <label>
        Page note
        <textarea
          ref={editor}
          disabled={busy}
          rows={4}
          value={body}
          placeholder="Write an observation…"
          onChange={(e) => {
            dirty.current = true;
            setBody(e.target.value);
            setStatus("Unsaved changes.");
          }}
        />
      </label>
      <label>
        Tags
        <input
          disabled={busy}
          value={tags}
          placeholder="Costume, symbolism, architecture"
          onChange={(e) => {
            dirty.current = true;
            setTags(e.target.value);
            setStatus("Unsaved changes.");
          }}
        />
      </label>
      <div className="vn-row">
        <button
          className="vn-primary"
          disabled={busy || !initial || (!body.trim() && !parseTags(tags).length)}
          onClick={() => commit(false)}
        >
          Save note
        </button>
        {saved && (
          <button disabled={busy} onClick={() => commit(true)}>
            Remove note
          </button>
        )}
        <span role="status">{status}</span>
      </div>
      <hr />
      <div className="vn-row">
        <strong aria-live="polite" aria-atomic="true">
          Notebook · {matches.length}
        </strong>
        <button disabled={!matches.length} onClick={() => download(matches)}>
          Export {query.trim() ? "matches" : "all"} as Markdown
        </button>
      </div>
      <input
        type="search"
        aria-label="Search bookmarks and notes"
        placeholder="Search bookmarks, notes and tags"
        value={query}
        onChange={(e) => {
          setLimit(batch);
          setQuery(e.target.value);
        }}
      />
      <div role="status" className="vn-feedback">
        {feedback}
      </div>
      {missingBookmarks.length > 0 && (
        <details className="vn-unlinked">
          <summary>Unavailable bookmarks ({missingBookmarks.length})</summary>
          <p>Only the original IDs remain. Link one only if you recognize it.</p>
          {missingBookmarks.map((id) => (
            <button key={id} disabled={busy || !initial} onClick={() => link(id, false)}>
              Link bookmark {id} to this page
            </button>
          ))}
        </details>
      )}
      {!rows.length && !missingBookmarks.length && (
        <p>Save a note or bookmark a page to start your notebook.</p>
      )}
      {rows.length > 0 && !matches.length && <p>No matches. Try another title, note or tag.</p>}
      {matches.slice(0, limit).map((row, index) => (
        <button
          ref={index === limit - batch ? firstNew : undefined}
          key={row.id}
          className="vn-entry"
          disabled={busy}
          onClick={() => {
            if (!row.visibleId) void link(row.id, false);
            else if (close()) onJump(row.visibleId);
          }}
        >
          {row.visibleId && (
            <img alt="" loading="lazy" src={pieceObjectUrl(row.visibleId) ?? undefined} />
          )}
          <span>
            <strong>
              {row.visibleId && <span className="sr-only">Go to </span>}
              {row.series} · {row.chapter} · p. {row.page}
            </strong>
            {row.label && <small>{row.label}</small>}
            {!row.visibleId && <small>Page unavailable · Link to this page</small>}
            {row.text && <span>{row.text}</span>}
            {row.tags.length > 0 && <small>{row.tags.map((t) => "#" + t).join("  ")}</small>}
          </span>
        </button>
      ))}
      {matches.length > limit && (
        <button disabled={busy} onClick={() => setLimit(limit + batch)}>
          Show more notes and bookmarks
        </button>
      )}
    </>
  );
}

export function Notebook(props: Props) {
  const [open, setOpen] = useState(false);
  const dirty = useRef(false);
  function close() {
    if (dirty.current && !window.confirm("Discard unsaved note changes?")) return false;
    dirty.current = false;
    setOpen(false);
    return true;
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (value) setOpen(true);
        else close();
      }}
    >
      <Dialog.Trigger aria-label="Notebook" title="Bookmarks and notes">
        <NotebookPen />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vn-mask" />
        <Dialog.Content
          className="vn-sheet scroll-py-1"
          onFocusCapture={revealDialogFocus}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div className="vn-row">
            <Dialog.Title>Reading notebook</Dialog.Title>
            <Dialog.Close aria-label="Close notebook">
              <X size={20} />
            </Dialog.Close>
          </div>
          <Editor key={props.current.id} {...props} close={close} dirty={dirty} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
