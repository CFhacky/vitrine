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
  noteSources,
  parseTags,
  readNotes,
  saveNote,
  type Citation,
  type ReadingNote,
} from "@/lib/notebook";

type Props = {
  current: Citation;
  bookmarkIds: string[];
  parts: string[];
  onBookmark: (id: string) => void;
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
  parts,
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
  const [part, setPart] = useState(() =>
    parts.find(id => notes.some(note => note.id === id)) ?? parts[0],
  );
  const saved = notes.find((note) => note.id === part);
  function selectPart(id: string) {
    if (part === id) return;
    if (dirty.current && !window.confirm("Discard unsaved note changes?")) return;
    const note = notes.find(row => row.id === id);
    dirty.current = false;
    setPart(id);
    setBody(note?.text ?? "");
    setTags(note?.tags.join(", ") ?? "");
    setStatus("");
  }
  const [body, setBody] = useState(saved?.text ?? "");
  const [tags, setTags] = useState(saved?.tags.join(", ") ?? "");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const { citations, targets } = useMemo(() => {
    const { pieces, shelves } = getCabinetSnapshot();
    const ids = new Set([...bookmarkIds, ...notes.map((row) => row.id)]);
    const pages = new Map<string, Citation>();
    const targets = new Map<string, string>();
    const byId = new Map(pieces.map(piece => [piece.id, piece]));
    for (const series of buildLibrary(
      pieces,
      shelves,
      new Set(),
      UNSORTED_ID,
    )) {
      for (const chapter of series.chapters)
        chapter.pieces.forEach((p, index) => {
          const { leaves, joins } = noteSources(byId.get(p.id) ?? p);
          for (const id of [...leaves, ...joins]) {
            if (!ids.has(id)) continue;
            const position = leaves.indexOf(id);
            const suffix = position < 0 ? " · Whole stitch" :
              leaves.length > 1 ? " · Part " + (position + 1) + "/" + leaves.length : "";
            pages.set(id, {
              id,
              series: series.name,
              chapter: chapter.label + suffix,
              page: index + 1,
            });
            targets.set(id, p.id);
          }
        });
    }
    return { citations: pages, targets };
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
          id: part,
          text: body.trim(),
          tags: parseTags(tags),
          changed: new Date().toISOString(),
        };
    try {
      setNotes(saveNote(localStorage, part, next));
    } catch {
      setStatus(
        "Could not save. Copy the text before closing and check browser storage.",
      );
      return;
    }
    dirty.current = false;
    setBody(next?.text ?? "");
    setTags(next?.tags.join(", ") ?? "");
    if (next && !bookmarkIds.includes(part)) onBookmark(part);
    setStatus(remove ? "Note removed." : "Note saved.");
  }

  return (
    <>
      <Dialog.Description>
        {current.series} · {current.chapter} · Page {current.page}
      </Dialog.Description>
      {parts.length > 1 && (
        <div>
          <div className="vn-row" role="group" aria-label="Original page">
            {parts.map((id, i) =>
              <button key={id} aria-pressed={id === part} onClick={() => selectPart(id)}
                className={id === part ? "vn-primary" : undefined}>
                {parts.length === 2 ? (i === 0 ? "Top" : "Bottom") : "Part " + (i+1)}
                {notes.some(note => note.id === id) && <span aria-hidden="true"> •</span>}
              </button>
            )}
          </div>
          <p>Each note stays with its original page if you split this image.</p>
        </div>
      )}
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
            const target = targets.get(row.id);
            if (target && close()) onJump(target);
          }}
        >
          {citations.has(row.id) && (
            <img
              alt=""
              loading="lazy"
              src={pieceObjectUrl(targets.get(row.id) ?? row.id) ?? undefined}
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
