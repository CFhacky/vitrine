import * as Dialog from "@radix-ui/react-dialog";
import { NotebookPen, X } from "lucide-react";
import { useMemo, useState, useRef } from "react";
import { getCabinetSnapshot, pieceObjectUrl, UNSORTED_ID } from "@/lib/cabinet-store";
import { buildLibrary } from "@/lib/library";
import { pageIndex, pageTargets } from "@/lib/page-targets";
import {
  notebookMarkdown,
  parseTags,
  readNotes,
  saveNote,
  type Citation,
  type ReadingNote,
} from "@/lib/notebook";

type Props = {
  current: Citation;
  parts: string[];
  bookmarkIds: string[];
  onBookmark: (id: string) => void;
  onJump: (id: string) => void;
};

type Location = Citation & { visibleId: string; label?: string };
type Entry = ReadingNote & Partial<Location>;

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
  const [status, setStatus] = useState("");
  const { citations, targets } = useMemo(() => {
    const { pieces, shelves } = getCabinetSnapshot();
    const ids = new Set([...bookmarkIds, ...notes.map((row) => row.id)]);
    const pages = new Map<string, Location>();
    const visibleId = pageIndex(pieces);
    const byId = new Map(pieces.map((piece) => [piece.id, piece]));
    let targets: ReturnType<typeof pageTargets> = [];
    for (const series of buildLibrary(pieces, shelves, new Set(), UNSORTED_ID)) {
      for (const chapter of series.chapters)
        chapter.pieces.forEach((p, index) => {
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
    return { citations: pages, targets };
  }, [bookmarkIds, notes, current.id]);
  const annotated = new Set(notes.map((row) => row.id));
  const rows: Entry[] = notes.map((note) => ({
    ...note,
    ...(citations.get(note.id) ?? { visibleId: undefined, label: undefined }),
  }));
  for (const id of new Set(bookmarkIds)) {
    const ref = citations.get(id);
    if (!annotated.has(id) && ref) rows.push({ ...ref, text: "", tags: [], changed: "" });
  }
  const matches = rows.filter((row) =>
    [row.series, row.chapter, row.label, row.text, ...row.tags]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );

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
      setNotes(saveNote(localStorage, targetId, next));
    } catch {
      setStatus("Could not save. Copy the text before closing and check browser storage.");
      return;
    }
    dirty.current = false;
    setBody(next?.text ?? "");
    setTags(next?.tags.join(", ") ?? "");
    if (next && !bookmarkIds.includes(targetId)) onBookmark(targetId);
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
          <p>
            Original notes stay on their own pages. A whole join note follows the top page after
            splitting.
          </p>
        </div>
      )}
      <label>
        Page note
        <textarea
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
          disabled={!initial || (!body.trim() && !parseTags(tags).length)}
          onClick={() => commit(false)}
        >
          Save note
        </button>
        {saved && <button onClick={() => commit(true)}>Remove note</button>}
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
        onChange={(e) => setQuery(e.target.value)}
      />
      {!rows.length && <p>Save a note or bookmark a page to start your notebook.</p>}
      {rows.length > 0 && !matches.length && <p>No matches. Try another title, note or tag.</p>}
      {matches.map((row) => (
        <button
          key={row.id}
          className="vn-entry"
          disabled={!row.visibleId}
          onClick={() => {
            if (row.visibleId && close()) onJump(row.visibleId);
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
            {!row.visibleId && <small>Page unavailable</small>}
            {row.text && <span>{row.text}</span>}
            {row.tags.length > 0 && <small>{row.tags.map((t) => "#" + t).join("  ")}</small>}
          </span>
        </button>
      ))}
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
        <Dialog.Content className="vn-sheet" onKeyDown={(e) => e.stopPropagation()}>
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
