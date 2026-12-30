import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { readNotes } from "@/lib/notebook";
import { notebookSubjects, type readThrough } from "@/lib/notebook-subjects";

type Props = {
  allowed: ReturnType<typeof readThrough>;
  visibleId: (id: string) => string;
  onJump: (id: string) => void;
};

export function NotebookSubjects({ allowed, visibleId, onJump }: Props) {
  const subjects = useMemo(() => {
    try {
      return notebookSubjects(readNotes(localStorage), visibleId, allowed);
    } catch {
      return null;
    }
  }, [allowed, visibleId]);
  const [filter, setFilter] = useState("");
  const [shown, setShown] = useState(batch);
  const nextHeading = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (shown > batch) nextHeading.current?.focus();
  }, [shown]);
  if (!subjects)
    return (
      <p role="alert">
        Could not read notebook subjects. Check local storage or restore a trusted backup.
      </p>
    );
  if (!subjects.length) return <p>Tag a page in the notebook to add a subject here.</p>;
  const search = filter.trim().normalize("NFKC").toLowerCase();
  const matches = subjects.filter((subject) =>
    subject.tag.normalize("NFKC").toLowerCase().includes(search),
  );
  return (
    <>
      <label>
        Find a subject
        <input
          type="search"
          autoComplete="off"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setShown(batch);
          }}
        />
      </label>
      <p role="status">
        {matches.length} {matches.length === 1 ? "subject" : "subjects"}
      </p>
      {matches.slice(0, shown).map((subject, i) => (
        <Subject
          key={subject.tag}
          subject={subject}
          search={search}
          onJump={onJump}
          focusRef={i === shown - batch ? nextHeading : undefined}
        />
      ))}
      {matches.length > shown && (
        <button type="button" onClick={() => setShown(shown + batch)}>
          Show more subjects
        </button>
      )}
    </>
  );
}

const batch = 24;

function Subject({
  subject: { tag, references },
  search,
  onJump,
  focusRef,
}: {
  subject: ReturnType<typeof notebookSubjects>[number];
  search: string;
  onJump: Props["onJump"];
  focusRef?: React.Ref<HTMLElement>;
}) {
  const heading = useId();
  const [limit, setLimit] = useState(0);
  const firstNew = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (limit > batch) firstNew.current?.focus();
  }, [limit]);

  // A note can belong to many subjects. Mount references only on demand,
  // and forget any revealed text when the subject closes.
  return (
    <details
      onToggle={(event) => {
        if (event.target === event.currentTarget) setLimit(event.currentTarget.open ? batch : 0);
      }}
    >
      <summary id={heading} ref={focusRef}>
        {tag} · {references.length} {references.length === 1 ? "note" : "notes"}
      </summary>
      {limit > 0 && (
        <>
          <ol>
            {references.slice(0, limit).map((ref, i) => (
              <li key={ref.id + "/" + i}>
                <button
                  type="button"
                  aria-describedby={heading}
                  ref={i === limit - batch ? firstNew : undefined}
                  onClick={() => onJump(ref.target)}
                >
                  Go to <span id={heading + "-" + i}>{ref.chapter} · p. {ref.page}</span>
                </button>
                {ref.text && (
                  // A matching subject stays expanded as the filter changes.
                  // Reset its note disclosures so a broader search hides old text.
                  <details
                    key={search}
                    onToggle={({ currentTarget: preview }) => {
                      if (!preview.open || !preview.contains(document.activeElement)) return;
                      if (preview.getBoundingClientRect().bottom > window.innerHeight)
                        preview.scrollIntoView({ block: "start" });
                    }}
                  >
                    <summary aria-describedby={heading + " " + heading + "-" + i}>
                      Show note {i + 1}
                    </summary>
                    <p>{ref.text}</p>
                  </details>
                )}
              </li>
            ))}
          </ol>
          {references.length > limit && (
            <button type="button" onClick={() => setLimit(limit + batch)}>
              Show more references for {tag}
            </button>
          )}
        </>
      )}
    </details>
  );
}
