import { revealDialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import type { useSeriesMetadata } from "./use-series-metadata";
import {
  BookOpen,
  ChevronDown,
  PencilLine,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import type { Chapter, Series } from "@/lib/library";
import { referenceFor } from "@/lib/chapter-reference";
import {
  arcChapters,
  cleanMetadata,
  emptyMetadata,
  STATUSES,
  type SeriesMetadata,
  type StoryArc,
} from "@/lib/series-metadata";
import { EditionComparison } from "./edition-comparison";
import "./series-details.css";

type Props = {
  series: Series;
  metadata: ReturnType<typeof useSeriesMetadata>;
  visibleId: (id: string) => string;
  onRead: (chapter: Chapter) => void;
  onEdition: (shelfId: string) => void;
};

function ArcEditor({
  series,
  arc,
  visibleId,
  onChange,
  remove,
}: {
  series: Series;
  arc: StoryArc;
  visibleId: (id: string) => string;
  onChange: (value: StoryArc) => void;
  remove: () => void;
}) {
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(series.chapters.length - 1);
  const visible = series.chapters.filter((ch) =>
    ch.label.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const { missing, available, updated, changes } = arcChapters(
    arc,
    series,
    visibleId,
  );
  const selected = new Set(available.map((ch) => ch.key));
  const reserved = new Set(missing.map((ch) => ch.key));
  function choose(chapters: Chapter[], include: boolean) {
    const ids = new Set(selected);
    for (const ch of chapters) {
      if (include && !reserved.has(ch.key)) ids.add(ch.key);
      else ids.delete(ch.key);
    }
    const existing = new Map(updated.map((ref) => [ref.key, ref]));
    const next = series.chapters
      .filter((ch) => ids.has(ch.key))
      .map((ch) => existing.get(ch.key) ?? referenceFor(ch));
    onChange({ ...arc, chapters: [...next, ...missing] });
  }
  const options = series.chapters.map((ch, index) => (
    <option key={ch.key} value={index}>
      {ch.label}
    </option>
  ));
  return (
    <section className="vm-arc">
      <label>
        Arc name
        <input
          value={arc.name}
          placeholder="Name this story arc"
          onChange={(e) => onChange({ ...arc, name: e.target.value })}
        />
      </label>
      <div className="vm-range">
        <label>
          From
          <select
            aria-label="From"
            value={from}
            onChange={(e) => setFrom(Number(e.target.value))}
          >
            {options}
          </select>
        </label>
        <label>
          Through
          <select
            aria-label="Through"
            value={to}
            onChange={(e) => setTo(Number(e.target.value))}
          >
            {options}
          </select>
        </label>
        <button
          type="button"
          disabled={from > to}
          onClick={() => choose(series.chapters.slice(from, to + 1), true)}
        >
          Add range
        </button>
      </div>
      {from > to && (
        <p role="alert">Choose an ending chapter after the start.</p>
      )}
      <div className="vm-flex">
        <strong>{available.length} selected</strong>
        <button
          type="button"
          disabled={!available.length}
          onClick={() => choose(series.chapters, false)}
        >
          Clear selection
        </button>
      </div>
      <input
        type="search"
        aria-label="Find chapter"
        value={search}
        placeholder="Find chapter"
        onChange={(e) => setSearch(e.target.value)}
      />
      <div className="vm-choices" role="group" aria-label="Chapters in arc">
        {visible.map((ch) => (
          <label key={ch.key}>
            <input
              type="checkbox"
              disabled={reserved.has(ch.key)}
              checked={selected.has(ch.key)}
              onChange={(e) => choose([ch], e.target.checked)}
            />
            {ch.label}
          </label>
        ))}
        {!visible.length && <p>No chapters match.</p>}
      </div>
      {changes > 0 && (
        <button
          type="button"
          onClick={() => onChange({ ...arc, chapters: updated })}
        >
          Update saved references ({changes})
        </button>
      )}
      {missing.length > 0 && (
        <div>
          <p role="status">
            Unavailable references stay in this arc. Choose a replacement only
            after checking its chapter in the library.
          </p>
          {missing.map((ref) => (
            <label key={ref.key}>
              Relink {ref.label}
              <select
                aria-label={"Relink " + ref.label}
                value=""
                onChange={(event) => {
                  const to = series.chapters.find(
                    (ch) => ch.key === event.target.value,
                  );
                  if (!to) return;
                  onChange({
                    ...arc,
                    chapters: updated.map((item) =>
                      item === ref ? referenceFor(to) : item,
                    ),
                  });
                }}
              >
                <option value="">Keep unavailable</option>
                {series.chapters.map((candidate, index) => (
                  <option
                    key={candidate.key}
                    value={candidate.key}
                    disabled={
                      selected.has(candidate.key) ||
                      (reserved.has(candidate.key) && candidate.key !== ref.key)
                    }
                  >
                    {index + 1}. {candidate.label} · {candidate.pieces.length}{" "}
                    pages
                  </option>
                ))}
              </select>
            </label>
          ))}
          <button
            type="button"
            onClick={() =>
              onChange({
                ...arc,
                chapters: updated.filter((item) => !missing.includes(item)),
              })
            }
          >
            Forget missing
          </button>
        </div>
      )}
      <button type="button" className="vm-delete" onClick={remove}>
        <Trash2 size={15} />
        Remove arc
      </button>
    </section>
  );
}

export function SeriesDetails({
  series,
  metadata,
  onRead,
  onEdition,
  visibleId,
}: Props) {
  const saved = metadata.records[series.shelfId];
  const { primary, linked, families } = metadata.editions;
  const siblings = families.get(saved?.editionOf ?? series.shelfId) ?? [];
  const unavailable =
    saved?.editionOf &&
    !siblings.some((book) => book.shelfId === saved.editionOf);
  const [open, setOpen] = useState(false);
  const [baseline, setBaseline] = useState<SeriesMetadata>();
  const [draft, setDraft] = useState<SeriesMetadata>(emptyMetadata);
  const [tags, setTags] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const [arcs, setArcs] = useState(false);
  const [message, setMessage] = useState("");
  const [changed, setChanged] = useState(false);
  const editing = draft.arcs.find((arc) => arc.id === active);

  function show(next: boolean) {
    if (next) {
      setBaseline(saved);
      setDraft(saved ?? emptyMetadata());
      setTags(saved?.tags.join(", ") ?? "");
      setActive(saved?.arcs[0]?.id ?? null);
      setMessage("");
      setChanged(false);
      setArcs(false);
    } else if (
      changed &&
      !window.confirm("Discard unsaved series details and story arc changes?")
    )
      return;
    setOpen(next);
  }
  function edit(change: Partial<SeriesMetadata>) {
    setChanged(true);
    setMessage("");
    setDraft({ ...draft, ...change });
  }
  function add() {
    const arc = { id: crypto.randomUUID(), name: "", chapters: [] };
    edit({ arcs: [...draft.arcs, arc] });
    setActive(arc.id);
  }
  function remove(arc: StoryArc) {
    if (
      (arc.name.trim() || arc.chapters.length) &&
      !window.confirm("Remove this arc? The chapters stay in your library.")
    )
      return;
    const remaining = draft.arcs.filter((a) => a.id !== arc.id);
    edit({ arcs: remaining });
    setActive(remaining[0]?.id ?? null);
  }
  function save() {
    try {
      metadata.save(series.shelfId, baseline, cleanMetadata(draft, tags));
      setOpen(false);
      setChanged(false);
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Could not save series details. Check browser storage.",
      );
    }
  }
  const byline =
    saved &&
    [
      saved.author && "Written by " + saved.author,
      saved.artist && "Art by " + saved.artist,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <div className="vm-summary">
      <div className="vm-flex">
        <div className="vm-byline">
          {saved?.alternateTitle && <i>{saved.alternateTitle}</i>}
          {saved?.edition && <strong>{saved.edition}</strong>}
          {unavailable && <span>Primary edition unavailable</span>}
          {byline && <span>{byline}</span>}
          {saved?.status && <strong>{saved.status}</strong>}
          {saved?.tags.map((tag) => (
            <span key={tag} className="vm-tag">
              #{tag}
            </span>
          ))}
        </div>
        <Dialog.Root open={open} onOpenChange={show}>
          <Dialog.Trigger className="vm-trigger">
            <PencilLine size={16} />
            Series details
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="vm-mask" />
            <Dialog.Content onFocusCapture={revealDialogFocus}
              className="vm-window"
              onKeyDown={(e) => e.stopPropagation()}
              onPaste={(e) => e.stopPropagation()}
            >
              <header className="vm-flex">
                <div>
                  <Dialog.Title>{series.name}</Dialog.Title>
                  <Dialog.Description>
                    Changes are saved in this browser and included in cabinet
                    backups.
                  </Dialog.Description>
                </div>
                <Dialog.Close aria-label="Close series details">
                  <X size={20} />
                </Dialog.Close>
              </header>
              <nav aria-label="Series details sections">
                <button
                  type="button"
                  aria-pressed={!arcs}
                  onClick={() => setArcs(false)}
                >
                  Details
                </button>
                <button
                  type="button"
                  aria-pressed={arcs}
                  onClick={() => setArcs(true)}
                >
                  Story arcs ({draft.arcs.length})
                </button>
              </nav>
              <div className="vm-content">
                {!arcs ? (
                  <div className="vm-form">
                    <label>
                      Alternate title
                      <input
                        value={draft.alternateTitle}
                        onChange={(e) =>
                          edit({ alternateTitle: e.target.value })
                        }
                      />
                    </label>
                    <div className="vm-pair">
                      <label>
                        Edition label
                        <input
                          placeholder="English hardcover"
                          value={draft.edition ?? ""}
                          onChange={(e) => edit({ edition: e.target.value })}
                        />
                      </label>
                      <label>
                        Alternate edition of
                        <select
                          aria-label="Alternate edition of"
                          disabled={linked.has(series.shelfId)}
                          value={draft.editionOf ?? ""}
                          onChange={(e) =>
                            edit({ editionOf: e.target.value || undefined })
                          }
                        >
                          <option value="">Independent or primary</option>
                          {unavailable && (
                            <option value={saved.editionOf}>
                              Unavailable primary
                            </option>
                          )}
                          {open &&
                            primary
                              .filter((book) => book.shelfId !== series.shelfId)
                              .map((book) => (
                                <option key={book.shelfId} value={book.shelfId}>
                                  {book.name}
                                  {metadata.records[book.shelfId]?.edition
                                    ? " · " +
                                      metadata.records[book.shelfId].edition
                                    : ""}
                                </option>
                              ))}
                        </select>
                      </label>
                    </div>
                    <p>
                      {linked.has(series.shelfId)
                        ? "Other editions link here. Unlink those editions first to change the primary."
                        : "Keep pages and reading progress separate. Search with edition:hardcover or your own label."}
                    </p>
                    <div className="vm-pair">
                      <label>
                        Author
                        <input
                          value={draft.author}
                          onChange={(e) => edit({ author: e.target.value })}
                        />
                      </label>
                      <label>
                        Artist
                        <input
                          value={draft.artist}
                          onChange={(e) => edit({ artist: e.target.value })}
                        />
                      </label>
                    </div>
                    <label>
                      Publication status
                      <select
                        aria-label="Publication status"
                        value={draft.status}
                        onChange={(e) =>
                          edit({
                            status: e.target.value as SeriesMetadata["status"],
                          })
                        }
                      >
                        {STATUSES.map((status) => (
                          <option value={status} key={status}>
                            {status || "Unknown"}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Tags
                      <input
                        value={tags}
                        placeholder="Historical, folklore, swordplay"
                        onChange={(e) => {
                          setTags(e.target.value);
                          setChanged(true);
                        }}
                      />
                    </label>
                    <label>
                      Series notes
                      <textarea
                        rows={4}
                        value={draft.notes}
                        onChange={(e) => edit({ notes: e.target.value })}
                      />
                    </label>
                    <p>
                      Find this series by author, artist, status, notes or
                      alternate title. Use #tag for tags and arc: followed by a
                      name for a story arc.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="vm-flex vm-picker">
                      {draft.arcs.length > 0 ? (
                        <select
                          aria-label="Choose story arc"
                          value={active ?? ""}
                          onChange={(e) => setActive(e.target.value)}
                        >
                          {draft.arcs.map((arc, index) => (
                            <option key={arc.id} value={arc.id}>
                              {arc.name.trim() || "New arc " + (index + 1)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <p>Organize chapters into named story arcs.</p>
                      )}
                      <button type="button" onClick={add}>
                        <Plus size={16} />
                        Add arc
                      </button>
                    </div>
                    {editing && (
                      <ArcEditor
                        key={editing.id}
                        visibleId={visibleId}
                        series={series}
                        arc={editing}
                        remove={() => remove(editing)}
                        onChange={(updated) =>
                          edit({
                            arcs: draft.arcs.map((arc) =>
                              arc.id === updated.id ? updated : arc,
                            ),
                          })
                        }
                      />
                    )}
                    <p>
                      Arcs follow chapter order and can overlap. Removing an arc
                      keeps all chapters.
                    </p>
                  </>
                )}
              </div>
              <footer>
                {(metadata.error || message) && (
                  <p role="alert">{metadata.error || message}</p>
                )}
                <div className="vm-flex">
                  <Dialog.Close>Cancel</Dialog.Close>
                  <button
                    type="button"
                    className="vm-save"
                    disabled={!!metadata.error || !changed}
                    onClick={save}
                  >
                    Save details
                  </button>
                </div>
              </footer>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </div>
      {siblings.length > 1 && (
        <nav className="vm-editions" aria-label="Other editions">
          <span>Other editions</span>
          {siblings
            .filter((book) => book.shelfId !== series.shelfId)
            .map((book) => {
              const label = metadata.records[book.shelfId]?.edition;
              return (
                <button
                  type="button"
                  key={book.shelfId}
                  onFocus={({ currentTarget }) => {
                    if (currentTarget.matches(":focus-visible") && currentTarget.offsetHeight > window.innerHeight)
                      currentTarget.scrollIntoView({ block: "start" });
                  }}
                  onClick={() => onEdition(book.shelfId)}
                >
                  {book.name}
                  {label && " · " + label}
                </button>
              );
            })}
          <EditionComparison
            current={series}
            alternatives={siblings.filter((book) => book.shelfId !== series.shelfId)}
            records={metadata.records}
          />
        </nav>
      )}
      {saved?.notes && (
        <details>
          <summary>Series notes</summary>
          <p className="vm-note">{saved.notes}</p>
        </details>
      )}
      {!!saved?.arcs.length && (
        <div className="vm-links">
          {saved.arcs.map((arc) => {
            const { available, missing } = arcChapters(arc, series, visibleId);
            return (
              <details key={arc.id}>
                <summary>
                  <ChevronDown size={16} />
                  {arc.name}{" "}
                  <small>
                    {available.length}{" "}
                    {available.length === 1 ? "chapter" : "chapters"}
                  </small>
                </summary>
                <div className="vm-buttons">
                  {available.map((ch) => (
                    <button
                      type="button"
                      key={ch.key}
                      onClick={() => onRead(ch)}
                    >
                      <BookOpen size={15} />
                      {ch.label}
                    </button>
                  ))}
                  {!!missing.length && (
                    <span>
                      Unavailable: {missing.map((c) => c.label).join(", ")}
                    </span>
                  )}
                </div>
              </details>
            );
          })}
        </div>
      )}
    </div>
  );
}
