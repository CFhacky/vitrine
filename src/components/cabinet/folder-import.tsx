import { runLocalImport } from "@/lib/import-coordinator";
import * as Dialog from "@radix-ui/react-dialog";
import { FolderOpen, X } from "lucide-react";
import { MAX_IMAGE, validatePage } from "@/lib/book-import";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { formatBytes } from "@/lib/format";
import {
  folderSelection,
  planFolder,
  prepareFolder,
  saveFolder,
  type FolderPlan,
  type FolderFile,
} from "@/lib/folder-import";
import { Button } from "./button";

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
  const [stage, setStage] = useState<Stage>("idle");
  const [plan, setPlan] = useState<FolderPlan | null>(null);
  const [notice, setNotice] = useState("");
  const [issue, setIssue] = useState("");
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

  async function preview(files: FolderFile[], mode?: FolderPlan["layout"]) {
    setView("");
    selection.current = files;
    setPlan(null);
    setIssue("");
    setStage("planning");
    setNotice("Reading folder names and ComicInfo metadata…");
    try {
      setPlan(await planFolder(files, mode));
    } catch (error) {
      setIssue(errorText(error));
    } finally {
      setStage("preview");
      setNotice("");
    }
  }
  async function openArchive(file: File) {
    setArchive(true);
    setIssue("");
    setNotice("Reading archive directory…");
    setStage("planning");
    try {
      const { archiveFiles } = await import("@/lib/archive-selection");
      await preview(await archiveFiles(file));
    } catch (error) {
      setIssue(errorText(error));
      setNotice("");
      setStage("preview");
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
    if (busy) return;
    selection.current = [];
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
        onClick={() => {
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
        onClick={() => archiveInput.current?.click()}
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
          if (file) void openArchive(file);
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
            onKeyDown={(event) => event.stopPropagation()}
            onDrop={(event) => {
              event.stopPropagation();
              event.preventDefault();
            }}
            className="fixed inset-x-3 top-1/2 z-50 mx-auto flex max-h-[92dvh] overflow-y-auto max-w-2xl -translate-y-1/2 flex-col gap-4 rounded-lg bg-surface p-4 text-fg shadow-xl sm:p-6"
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
              <Dialog.Close aria-label="Close folder import" disabled={busy} className="p-2">
                <X size={20} />
              </Dialog.Close>
            </div>
            {plan && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="break-all">
                    {plan.root} · {plan.ignored} {plan.ignored === 1 ? "file" : "files"} ignored
                  </span>
                  <label>
                    Group as{" "}
                    <select
                      disabled={busy}
                      value={plan.layout}
                      onChange={(event) =>
                        void preview(selection.current, event.target.value as FolderPlan["layout"])
                      }
                      className="rounded border border-line bg-raised p-2"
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
                          <label className="flex min-w-32 flex-1 items-center gap-2">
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
                      <span role="status">
                        Checking {done} of {summary.count}
                      </span>
                    </>
                  )}
                </div>
              )
            )}
            {issue && (
              <p className="break-words text-danger" role="alert">
                {issue}
              </p>
            )}
            {(notice || stage === "saving") && (
              <p role="status">{stage === "saving" ? "Saving originals…" : notice}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {stage === "checking" ? (
                <Button tone="quiet" onClick={() => controller.current?.abort()}>
                  Cancel import
                </Button>
              ) : (
                <Dialog.Close asChild>
                  <Button tone="quiet" disabled={busy}>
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
    let active = true;
    let preview = "";
    setUrl("");
    setError("");
    async function load() {
      if (file.size > MAX_IMAGE) throw Error("Above 32 MiB.");
      const page = await validatePage(new Uint8Array(await file.arrayBuffer()), file.name);
      if (active) {
        preview = URL.createObjectURL(page.blob);
        setUrl(preview);
      }
    }
    void load().catch((error) => {
      if (active) setError(errorText(error));
    });
    return () => {
      active = false;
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
        {error && <p className="break-all text-sm text-danger">{error}</p>}
      </div>
    </div>
  );
}
