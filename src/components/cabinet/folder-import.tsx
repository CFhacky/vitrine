import { runLocalImport } from "@/lib/import-coordinator";
import * as Dialog from "@radix-ui/react-dialog";
import { FolderOpen, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { formatBytes } from "@/lib/format";
import {
  FolderDrafts,
  folderSelection,
  planFolder,
  prepareFolder,
  previewFolderPage,
  saveFolder,
  type FolderPlan,
  type FolderFile,
} from "@/lib/folder-import";
import { Button } from "./button";
import { dialogFocus } from "./dialog-focus";

type Stage = "idle" | "planning" | "preview" | "checking" | "saving" | "done";
function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Could not read this folder.";
}

export function FolderImport({
  disabled = false,
  onBusyChange,
}: {
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [view, setView] = useState("");
  const archiveInput = useRef<HTMLInputElement>(null);
  const [archive, setArchive] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const selection = useRef<FolderFile[]>([]);
  const drafts = useRef<FolderDrafts | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [plan, setPlan] = useState<FolderPlan | null>(null);
  const [notice, setNotice] = useState("");
  const [issue, setIssue] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const grouping = useRef<HTMLSelectElement>(null);
  const regrouping = useRef(false);
  const actions = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const problem = useRef<HTMLParagraphElement>(null);
  const [stopping, setStopping] = useState(false);
  const [done, setDone] = useState(0);
  const busy = stage === "planning" || stage === "checking" || stage === "saving";
  const summary = useMemo(() => {
    if (!plan) return null;
    try {
      return folderSelection(plan);
    } catch (error) {
      return errorText(error);
    }
  }, [plan]);

  useEffect(() => () => controller.current?.abort(), []);

  // The active button is disabled or removed on every import transition.
  const previous = useRef(stage);
  useLayoutEffect(() => {
    if (stage === "saving") status.current?.focus();
    if (stage === "checking" || stage === "done") {
      const action = actions.current?.querySelector("button");
      action?.focus();
      // Keep progress above Cancel visible when the actions wrap.
      if (stage === "checking") action?.scrollIntoView({ block: "end" });
    }
    if (stage === "preview") {
      const retry =
        previous.current === "checking" || previous.current === "saving"
          ? actions.current?.querySelector<HTMLButtonElement>("button:last-child")
          : null;
      const feedback = problem.current ?? status.current;
      const panel = feedback?.closest('[role="dialog"]');
      // Restore the rebuilt selector only if regrouping left focus on the dialog or body.
      if (
        regrouping.current &&
        !feedback?.textContent &&
        (document.activeElement === panel || document.activeElement === document.body)
      ) {
        grouping.current?.focus();
      }
      regrouping.current = false;
      // Keep retry focused when both fit. On short screens, show the
      // reason the import stopped first, then Tab to the actions.
      if (
        feedback?.textContent &&
        panel &&
        (!retry ||
          retry.getBoundingClientRect().bottom - feedback.getBoundingClientRect().top >
            panel.clientHeight)
      ) {
        feedback.focus();
        feedback.scrollIntoView({ block: "start" });
      } else {
        retry?.focus();
        if (feedback?.textContent) feedback.scrollIntoView({ block: "nearest" });
      }
    }
    previous.current = stage;
  }, [stage]);

  async function preview(source: FolderFile[] | File, mode?: FolderPlan["layout"]) {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    selection.current = [];
    if (!mode) drafts.current = new FolderDrafts();
    regrouping.current = !!mode;
    setArchive(Array.isArray(source) ? !!source[0]?.archive : true);
    setView("");
    setPlan(null);
    setIssue("");
    setStage("planning");
    setNotice(
      Array.isArray(source)
        ? "Reading folder names and ComicInfo metadata…"
        : "Reading archive directory…",
    );
    try {
      const files = Array.isArray(source)
        ? source
        : await (await import("@/lib/archive-selection")).archiveFiles(source, abort.signal);
      const next = await planFolder(files, mode, abort.signal, mode ? plan : null);
      if (!abort.signal.aborted) {
        if (mode) drafts.current?.restore(next);
        selection.current = files;
        setPlan(next);
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        // Regrouping reads metadata again. A failed read must leave the
        // original selection editable, without carrying it to another pick.
        if (mode && plan && Array.isArray(source)) {
          selection.current = source;
          setPlan(plan);
          setIssue("Could not regroup these chapters. Your previous selection is still available.");
        } else setIssue(errorText(error));
      }
    } finally {
      if (controller.current === abort) {
        controller.current = null;
        setStage("preview");
        setNotice("");
      }
    }
  }
  function edit(index: number, update: (group: FolderPlan["series"][number]) => void) {
    if (!plan || busy) return;
    const series = [...plan.series];
    const copy = {
      ...series[index],
      chapters: series[index].chapters.map((ch) => ({ ...ch })),
    };
    update(copy);
    series[index] = copy;
    setIssue("");
    setNotice("");
    setPlan({ ...plan, series });
  }
  function close() {
    if (stage === "checking" || stage === "saving") return;
    controller.current?.abort();
    controller.current = null;
    selection.current = [];
    drafts.current = null;
    setStage("idle");
    setArchive(false);
    setView("");
    setPlan(null);
    setNotice("");
    setIssue("");
  }
  async function start() {
    if (!plan || !summary || typeof summary === "string" || busy || disabled) return;
    const abort = new AbortController();
    controller.current = abort;
    setIssue("");
    setNotice("");
    setStopping(false);
    setDone(0);
    setStage("checking");
    setView("");
    onBusyChange?.(true);
    try {
      const books = await prepareFolder(plan, abort.signal, setDone);
      abort.signal.throwIfAborted();
      setStage("saving");
      const { saved, skipped } = await runLocalImport(() => saveFolder(books));
      setPlan(null);
      selection.current = [];
      drafts.current = null;
      setNotice(
        saved + (saved === 1 ? " page" : " pages") + " added · " + skipped + " already saved",
      );
      setStage("done");
      setView("");
    } catch (error) {
      setStage("preview");
      if (abort.signal.aborted) setNotice("Cancelled before saving. Your cabinet is unchanged.");
      else setIssue(errorText(error));
    } finally {
      controller.current = null;
      onBusyChange?.(false);
    }
  }
  return (
    <>
      <Button
        type="button"
        tone="quiet"
        disabled={disabled || busy}
        onClick={(event) => {
          opener.current = event.currentTarget;
          if (input.current && "webkitdirectory" in input.current) input.current.click();
          else toast.error("Folder selection is unavailable. Use Files to open a CBZ or ZIP.");
        }}
      >
        <FolderOpen className="size-4" />
        Folder
      </Button>
      <input
        type="file"
        multiple
        hidden
        aria-label="Choose image folder"
        ref={(node) => {
          input.current = node;
          node?.setAttribute("webkitdirectory", "");
        }}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) void preview(files);
        }}
      />
      <Button
        type="button"
        tone="quiet"
        disabled={disabled || busy}
        onClick={(event) => {
          opener.current = event.currentTarget;
          archiveInput.current?.click();
        }}
      >
        Large ZIP
      </Button>
      <input
        type="file"
        hidden
        ref={archiveInput}
        aria-label="Choose ZIP or ZIP64"
        accept="application/zip,application/vnd.comicbook+zip,.zip"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void preview(file);
        }}
      />
      <Dialog.Root
        open={stage !== "idle"}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
          <Dialog.Content
            {...dialogFocus}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const target = opener.current;
              if (target?.getClientRects().length) target.focus();
              else
                document.querySelector<HTMLButtonElement>('[aria-controls="vt-import"]')?.focus();
            }}
            onKeyDown={(event) => event.stopPropagation()}
            onDrop={(event) => {
              event.stopPropagation();
              event.preventDefault();
            }}
            className="fixed inset-x-[min(0.75rem,12px)] top-1/2 z-50 mx-auto flex max-h-[92dvh] overflow-y-auto max-w-2xl -translate-y-1/2 flex-col gap-[min(1rem,16px)] rounded-lg bg-surface p-[min(1rem,16px)] text-fg shadow-xl wrap-anywhere sm:p-6"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <Dialog.Title className="font-display text-2xl">
                  {stage === "done"
                    ? "Import complete"
                    : archive
                      ? "Import from archive"
                      : "Import a folder"}
                </Dialog.Title>
                <Dialog.Description className="text-sm text-muted">
                  {archive &&
                    "Select chapters up to 256 MiB. Reopen the same archive to import another batch. "}
                  Images stay on this device. Original files are copied without resizing.
                </Dialog.Description>
              </div>
              <Dialog.Close
                aria-label="Close folder import"
                disabled={stage === "checking" || stage === "saving"}
                className="p-2"
              >
                <X size={20} />
              </Dialog.Close>
            </div>
            {plan && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="break-all">
                    {plan.root} · {plan.ignored} {plan.ignored === 1 ? "file" : "files"} ignored
                  </span>
                  <label className="min-w-0">
                    Group as{" "}
                    <select
                      ref={grouping}
                      disabled={busy}
                      value={plan.layout}
                      onChange={(event) =>
                        void preview(selection.current, event.target.value as FolderPlan["layout"])
                      }
                      className="max-w-full rounded border border-line bg-raised p-2"
                    >
                      <option value="series">One series or metadata</option>
                      <option value="library">Series by subfolder</option>
                    </select>
                  </label>
                </div>
                <div className="min-h-32 flex-1 overflow-y-auto border-y border-line">
                  {plan.series.map((series, i) => (
                    <div key={i} className="space-y-2 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="min-w-0 grow text-sm">
                          Series name
                          <input
                            className="block w-full rounded border border-line bg-raised px-2 py-1.5 font-medium"
                            type="text"
                            maxLength={40}
                            value={series.title}
                            disabled={busy}
                            onChange={(event) =>
                              edit(i, (group) => {
                                group.title = event.target.value;
                                drafts.current?.rememberTitle(group);
                              })
                            }
                          />
                        </label>
                        <button
                          type="button"
                          className="p-2 text-sm underline"
                          disabled={busy}
                          onClick={() =>
                            edit(i, (group) => {
                              const all = group.chapters.every((ch) => ch.selected);
                              group.chapters.forEach((ch) => (ch.selected = !all));
                            })
                          }
                        >
                          {series.chapters.every((ch) => ch.selected)
                            ? "Deselect all"
                            : "Select all"}
                        </button>
                      </div>
                      {series.chapters.map((ch, j) => (
                        <div
                          key={ch.path}
                          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2"
                        >
                          <label className="flex min-w-[min(100%,8rem)] flex-1 items-center gap-2">
                            <input
                              type="checkbox"
                              className="size-5 shrink-0"
                              checked={ch.selected}
                              disabled={busy}
                              onChange={() =>
                                edit(i, (g) => {
                                  g.chapters[j].selected = !ch.selected;
                                })
                              }
                            />
                            <span className="min-w-0 break-all text-sm">
                              {ch.path}
                              <small className="block text-muted">
                                {ch.files.length} {ch.files.length === 1 ? "page" : "pages"} ·{" "}
                                {ch.files[0].name}
                                {ch.files.length > 1 ? " → " + ch.files.at(-1)?.name : ""}
                              </small>
                            </span>
                          </label>
                          <input
                            aria-label={"Chapter label for " + ch.path}
                            disabled={busy || !ch.selected}
                            className="w-32 max-w-full rounded border border-line bg-raised p-2 text-sm"
                            type="text"
                            value={ch.label}
                            onChange={(event) =>
                              edit(i, (g) => {
                                g.chapters[j].label = event.target.value;
                                drafts.current?.rememberLabel(g.chapters[j]);
                              })
                            }
                          />
                          <button
                            type="button"
                            aria-expanded={view === ch.path}
                            disabled={busy}
                            aria-label={"Preview " + ch.path}
                            onClick={() => setView(view === ch.path ? "" : ch.path)}
                            className="text-sm text-brass underline p-2"
                          >
                            {view === ch.path ? "Hide preview" : "Preview"}
                          </button>
                          {view === ch.path && <PagePreview files={ch.files} />}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </>
            )}
            {typeof summary === "string" ? (
              <p role="alert" className="text-sm text-danger">
                {summary}
              </p>
            ) : (
              summary && (
                <div className="text-sm">
                  {summary.chapters} {summary.chapters === 1 ? "chapter" : "chapters"} ·{" "}
                  {summary.count} {summary.count === 1 ? "page" : "pages"} ·{" "}
                  {formatBytes(summary.bytes)}
                  {stage === "checking" && (
                    <>
                      <progress
                        aria-label="Checking images"
                        className="block w-full"
                        max={summary.count}
                        value={done}
                      />
                      <span>
                        Checking {done} of {summary.count}
                      </span>
                    </>
                  )}
                </div>
              )
            )}
            {issue && (
              <p ref={problem} tabIndex={-1} className="break-words text-danger" role="alert">
                {issue}
              </p>
            )}
            {/* Keep one live region. Announce milestones instead of every decoded page. */}
            <p
              role="status"
              ref={status}
              tabIndex={-1}
              className={notice || stage === "saving" ? "" : "sr-only"}
            >
              {stage === "checking" && summary && typeof summary !== "string"
                ? stopping
                  ? "Cancelling import…"
                  : "Checking images, " +
                    Math.floor((done * 10) / summary.count) * 10 +
                    "% complete"
                : stage === "saving"
                  ? "Saving originals…"
                  : notice}
            </p>
            <div ref={actions} className="flex flex-wrap justify-end gap-2">
              {stage === "checking" ? (
                <Button
                  tone="quiet"
                  aria-disabled={stopping}
                  onClick={() => {
                    if (stopping) return;
                    setStopping(true);
                    controller.current?.abort();
                  }}
                >
                  {stopping ? "Cancelling…" : "Cancel import"}
                </Button>
              ) : (
                <Dialog.Close asChild>
                  <Button tone="quiet" disabled={stage === "saving"}>
                    {stage === "done" ? "Done" : "Cancel"}
                  </Button>
                </Dialog.Close>
              )}
              {plan && (
                <Button
                  disabled={disabled || busy || !summary || typeof summary === "string"}
                  onClick={() => void start()}
                >
                  Import selected
                </Button>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function PagePreview({ files }: { files: FolderFile[] }) {
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const file = files[index] ?? files[0];
  useEffect(() => {
    const abort = new AbortController();
    let preview = "";
    setUrl("");
    setError("");
    async function load() {
      const blob = await previewFolderPage(file, abort.signal);
      if (!abort.signal.aborted) {
        preview = URL.createObjectURL(blob);
        setUrl(preview);
      }
    }
    void load().catch((error) => {
      if (!abort.signal.aborted) setError(errorText(error));
    });
    return () => {
      abort.abort();
      if (preview) URL.revokeObjectURL(preview);
    };
  }, [file]);
  return (
    <div className="flex w-full flex-wrap items-start gap-3 rounded-md bg-raised p-2">
      <div className="flex h-44 w-32 max-w-full items-center justify-center overflow-hidden bg-black/5 text-xs">
        {url ? (
          <img
            className="max-h-full max-w-full object-contain"
            alt={"Preview of " + file.name}
            src={url}
          />
        ) : error ? (
          "Unavailable"
        ) : (
          "Loading..."
        )}
      </div>
      <div className="min-w-0 flex-1">
        <label className="block text-sm">
          Page order
          <select
            aria-label="Page order"
            value={index}
            onChange={(event) => setIndex(Number(event.target.value))}
            size={Math.min(6, Math.max(2, files.length))}
            className="block w-full max-w-full rounded border border-line bg-surface text-fg"
          >
            {files.map((f, i) => (
              <option key={i} value={i}>
                {i + 1}. {f.name}
              </option>
            ))}
          </select>
        </label>
        <small className="break-all text-muted">
          {file.name} · {formatBytes(file.size)}
        </small>
        {error && (
          <p role="alert" className="break-all text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
