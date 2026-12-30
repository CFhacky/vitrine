import * as Dialog from "@radix-ui/react-dialog";
import { NotebookPen, X } from "lucide-react";
import { useMemo, useState, useRef } from "react";
import {
  getCabinetSnapshot,
  pieceObjectUrl,
  UNSORTED_ID,
} from "@/lib/cabinet-store";
import { buildLibrary } from "@/lib/library";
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
  bookmarkIds: string[];
  bookmarked: boolean;
  onBookmark: () => void;
  onJump: (id: string) => void;
};

function download(rows: ReadingNote[]) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([notebookMarkdown(rows)], { type: "text/markdown;charset=utf-8" }),
  );
  link.download = "Vitrine-notebook.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function Editor({
  current,
  bookmarkIds,
  bookmarked,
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
  const saved = notes.find((note) => note.id === current.id);
  const [body, setBody] = useState(saved?.text ?? "");
  const [tags, setTags] = useState(saved?.tags.join(", ") ?? "");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const citations = useMemo(() => {
    const { pieces, shelves } = getCabinetSnapshot();
    const ids = new Set([...bookmarkIds, ...notes.map((row) => row.id)]);
    const pages = new Map<string, Citation>();
    for (const series of buildLibrary(
      pieces,
      shelves,
      new Set(),
      UNSORTED_ID,
    )) {
      for (const chapter of series.chapters)
        chapter.pieces.forEach((p, index) => {
          if (ids.has(p.id))
            pages.set(p.id, {
              id: p.id,
              series: series.name,
              chapter: chapter.label,
              page: index + 1,
            });
        });
    }
    return pages;
  }, [bookmarkIds, notes]);
  const annotated = new Set(notes.map((row) => row.id));
  const rows: ReadingNote[] = notes.map((note) => ({
    ...note,
    ...citations.get(note.id),
  }));
  for (const id of bookmarkIds) {
    const ref = citations.get(id);
    if (!annotated.has(id) && ref)
      rows.push({ ...ref, text: "", tags: [], changed: "" });
  }
  const matches = rows.filter((row) =>
    [row.series, row.chapter, row.text, ...row.tags]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );

  function commit(remove: boolean) {
    if (remove && !window.confirm("Remove this note? The bookmark will stay."))
      return;
    const next = remove
      ? null
      : {
          ...current,
          text: body.trim(),
          tags: parseTags(tags),
          changed: new Date().toISOString(),
        };
    try {
      setNotes(saveNote(localStorage, current.id, next));
    } catch {
      setStatus(
        "Could not save. Copy the text before closing and check browser storage.",
      );
      return;
    }
    dirty.current = false;
    setBody(next?.text ?? "");
    setTags(next?.tags.join(", ") ?? "");
    if (next && !bookmarked) onBookmark();
    setStatus(remove ? "Note removed." : "Note saved.");
  }

  return (
    <>
      <Dialog.Description>
        {current.series} · {current.chapter} · Page {current.page}
      </Dialog.Description>
      {initial === null && (
        <p role="alert">
          Notebook unavailable. Check browser storage or restore a trusted
          backup.
        </p>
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
        <strong>Notebook · {matches.length}</strong>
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
      {!rows.length && (
        <p>Save a note or bookmark a page to start your notebook.</p>
      )}
      {matches.map((row) => (
        <button
          key={row.id}
          className="vn-entry"
          disabled={!citations.has(row.id)}
          onClick={() => {
            if (close()) onJump(row.id);
          }}
        >
          {citations.has(row.id) && (
            <img
              alt=""
              loading="lazy"
              src={pieceObjectUrl(row.id) ?? undefined}
            />
          )}
          <span>
            <strong>
              {row.series} · {row.chapter} · p. {row.page}
            </strong>
            {!citations.has(row.id) && <small>Page unavailable</small>}
            {row.text && <span>{row.text}</span>}
            {row.tags.length > 0 && (
              <small>{row.tags.map((t) => "#" + t).join("  ")}</small>
            )}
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
    if (dirty.current && !window.confirm("Discard unsaved note changes?"))
      return false;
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
          className="vn-sheet"
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div className="vn-row">
            <Dialog.Title>Reading notebook</Dialog.Title>
            <Dialog.Close aria-label="Close notebook">
              <X size={20} />
            </Dialog.Close>
          </div>
          <Editor
            key={props.current.id}
            {...props}
            close={close}
            dirty={dirty}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
