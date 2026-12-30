import { useMemo, useState } from "react";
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
          onChange={(e) => setFilter(e.target.value)}
        />
      </label>
      <p role="status">
        {matches.length} {matches.length === 1 ? "subject" : "subjects"}
      </p>
      {matches.map(({ tag, references }) => (
        <details key={tag}>
          <summary>
            {tag} · {references.length} {references.length === 1 ? "note" : "notes"}
          </summary>
          <ol>
            {references.map((ref, i) => (
              <li key={ref.id + "/" + i}>
                <button type="button" onClick={() => onJump(ref.target)}>
                  Go to {ref.chapter} · p. {ref.page}
                </button>
                {ref.text && (
                  <details>
                    <summary>Show note {i + 1}</summary>
                    <p>{ref.text}</p>
                  </details>
                )}
              </li>
            ))}
          </ol>
        </details>
      ))}
    </>
  );
}
