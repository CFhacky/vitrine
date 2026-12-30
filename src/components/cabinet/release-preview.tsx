import { useRef, useState } from "react";
import { chapterLabel } from "@/lib/library";
import { Button } from "./button";

export type ReleaseOption = { url: string; history?: string };

export function ReleasePreview({
  disabled,
  discover,
  onImport,
}: {
  disabled: boolean;
  discover: () => Promise<ReleaseOption[]>;
  onImport: (urls: string[]) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const version = useRef(0);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<ReleaseOption[]>([]);
  const [chosen, setChosen] = useState(new Set<string>());
  const [error, setError] = useState("");

  function close() {
    version.current++;
    requestAnimationFrame(() =>
      container.current?.querySelector("button")?.focus(),
    );
    setRows([]);
    setLoading(false);
    setError("");
  }
  async function preview() {
    const ticket = ++version.current;
    setLoading(true);
    setError("");
    try {
      const options = await discover();
      if (version.current !== ticket) return;
      if (!options.length) throw new Error("No releases matched this range.");
      setRows(options);
      requestAnimationFrame(() =>
        container.current?.querySelector("h3")?.focus(),
      );
      setChosen(
        new Set(
          options.filter((r) => r.history !== "complete").map((r) => r.url),
        ),
      );
    } catch (err) {
      if (version.current === ticket)
        setError(err instanceof Error ? err.message : "Preview failed.");
    } finally {
      if (version.current === ticket) setLoading(false);
    }
  }

  return (
    <div ref={container} className="min-w-0">
      <Button
        tone="quiet"
        disabled={disabled}
        aria-expanded={!!rows.length}
        onClick={rows.length || loading ? close : preview}
      >
        {rows.length
          ? "Close preview"
          : loading
            ? "Dismiss preview"
            : "Preview releases"}
      </Button>
      {loading && <div role="status">Reading the release list.</div>}
      {error && (
        <p role="alert" className="break-words text-sm text-danger">
          {error}
        </p>
      )}
      {!!rows.length && (
        <section
          aria-label="Release preview"
          className="rounded-md border border-line bg-raised p-3"
        >
          <h3 tabIndex={-1} className="font-semibold" aria-live="polite">
            {chosen.size} of {rows.length} selected
          </h3>
          <p className="text-sm text-muted">
            Up to 500 releases per import. Previously completed imports start
            unchecked. Files are checked again when imported.
          </p>
          <div className="my-2 flex flex-wrap gap-2">
            <Button
              tone="quiet"
              onClick={() => setChosen(new Set(rows.map((r) => r.url)))}
            >
              Select all releases
            </Button>
            <Button tone="quiet" onClick={() => setChosen(new Set())}>
              Select none
            </Button>
          </div>
          <div className="max-h-72 divide-y divide-line overflow-auto">
            {rows.map(({ url, history }) => (
              <label
                key={url}
                className="flex min-h-12 cursor-pointer items-center gap-3 px-2 hover:bg-surface"
              >
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-brass"
                  checked={chosen.has(url)}
                  onChange={() => {
                    const next = new Set(chosen);
                    if (next.has(url)) next.delete(url);
                    else next.add(url);
                    setChosen(next);
                  }}
                />
                <span className="min-w-0 flex-1">
                  {chapterLabel(url) ?? "Gallery"}
                  <span
                    className="block truncate text-xs text-muted"
                    title={url}
                  >
                    {url}
                  </span>
                </span>
                <span className="text-xs text-muted">{history ?? "New"}</span>
              </label>
            ))}
          </div>
          <Button
            className="mt-3"
            disabled={disabled || !chosen.size}
            onClick={() => {
              onImport(rows.filter((r) => chosen.has(r.url)).map((r) => r.url));
              close();
            }}
          >
            Import selected releases
          </Button>
        </section>
      )}
    </div>
  );
}
