import { stageExport } from "@/lib/export-stage";
import { useEffect, useRef, useState } from "react";
import { recordExport } from "@/lib/record-export";
import { ExportIssue, exportMessage } from "@/lib/export-issue";
import { streamZip64, type ArchiveFiles } from "@/lib/stream-archive";
import { Button } from "@/components/cabinet/button";
import {
  cbzDownloadName,
  cbzStored,
  pickDirectory,
  writeDirectory,
  zipDownloadName,
  zipStored,
} from "@/lib/export-set";

export function SaveDesk({
  label,
  files,
  framed = false,
  onWritten,
}: {
  label: string;
  files: ArchiveFiles;
  framed?: boolean;
  onWritten?: () => void;
}) {
  const [note, setNote] = useState("");
  const [job, setJob] = useState<"folder" | "zip64" | "packing" | null>(null);
  const busy = job !== null;
  const [archiveHref, setArchiveHref] = useState<string | null>(null);
  const [archiveName, setArchiveName] = useState("");
  const active = useRef<AbortController | null>(null);
  const [canStream, setCanStream] = useState(false);
  useEffect(() => {
    setCanStream(!framed && "showSaveFilePicker" in window);
    return () => active.current?.abort();
  }, [files, framed]);
  const zipName = zipDownloadName(label);
  const cbzName = cbzDownloadName(label);

  useEffect(() => {
    setArchiveHref((current) => {
      if (current) URL.revokeObjectURL(current);
      return null;
    });
    setArchiveName("");
    setNote("");
  }, [files]);

  useEffect(() => {
    return () => {
      if (archiveHref) URL.revokeObjectURL(archiveHref);
    };
  }, [archiveHref]);

  async function chooseFolder() {
    if (files.length === 0 || busy) return;
    const controller = new AbortController();
    active.current = controller;
    setJob("folder");
    setNote("Choose a destination…");
    let selected = false;
    let created = "";
    try {
      const directory = await pickDirectory();
      selected = true;
      controller.signal.throwIfAborted();
      if (!directory.getDirectoryHandle) throw new ExportIssue("Choose a folder that supports subfolders.");
      const name = "Vitrine-" + new Date().toISOString().replace(/[:.]/g,"-") + "-" + crypto.randomUUID().slice(0,8);
      // The browser may create this subfolder after the drive responds,
      // even if we stop waiting. Keep its name visible for cleanup.
      created = name;
      const destination = await stageExport(
        directory.getDirectoryHandle(name, {create:true}),
        controller.signal,
      );
      await writeDirectory(destination,files,(done,total)=>setNote(`Writing ${done} of ${total}`),controller.signal);
      recordExport({ title:label,format:"Folder",count:files.length,outcome:"written" });
      onWritten?.();
      setNote(`Wrote ${files.length} files into ${name}, in scan order (with ComicInfo.xml + manifest.json).`);
    } catch (error) {
      const stopped = controller.signal.aborted || (!selected && error instanceof DOMException && error.name==="AbortError");
      const issue = stopped ? "Folder save cancelled." : exportMessage(error, "Could not write that folder. Check permissions and free space, then retry.");
      setNote(issue + (created ? " Partial files may remain in " + created + "." : ""));
    } finally {
      active.current = null;
      setJob(null);
    }
  }

  async function saveLargeArchive() {
    if (!files.length || busy) return;
    const controller = new AbortController();
    active.current = controller;
    setJob("zip64");
    setNote("Choose a ZIP destination…");
    let selected = false;
    try {
      const picker = window as unknown as {
        showSaveFilePicker(options: {suggestedName:string}): Promise<FileSystemFileHandle>;
      };
      const handle = await picker.showSaveFilePicker({suggestedName:zipName});
      selected = true;
      setNote("Preparing ZIP64 · 0 of " + files.length);
      await streamZip64(files, () => handle.createWritable(), controller.signal,
        (done,total) => setNote("Writing ZIP64 · " + done + " of " + total));
      recordExport({title:label, format:"ZIP64", count:files.length, outcome:"written"});
      onWritten?.();
      setNote("Wrote ZIP64 · " + files.length + " files. Check the archive before deleting originals.");
    } catch (error) {
      if (controller.signal.aborted || (!selected && error instanceof DOMException && error.name === "AbortError"))
        setNote("ZIP64 save cancelled.");
      else setNote(exportMessage(error, "Could not write ZIP64. Check the destination and free space, then retry."));
    } finally {
      active.current = null;
      setJob(null);
    }
  }

  async function packArchive(kind: "zip" | "cbz") {
    if (files.length === 0 || busy) return;
    setJob("packing");
    setNote(kind === "cbz" ? "Packing CBZ…" : "Packing the zip…");
    try {
      const controller = new AbortController();
      active.current = controller;
      const pack = kind === "cbz" ? cbzStored : zipStored;
      const blob = await pack(files,controller.signal,(done,total)=>setNote(`Packing ${done} of ${total}`));
      controller.signal.throwIfAborted();
      const href = URL.createObjectURL(blob);
      setArchiveHref((current) => {
        if (current) URL.revokeObjectURL(current);
        return href;
      });
      setArchiveName(kind === "cbz" ? cbzName : zipName);
      setNote(
        kind === "cbz"
          ? "The CBZ is ready. Press Save CBZ."
          : "The zip is packed. Press Save zip. Then unzip it into a folder.",
      );
    } catch (error) {
      setNote(active.current?.signal.aborted ? "Packing cancelled." : exportMessage(error, `Could not pack that ${kind.toUpperCase()}. Check the original pages or export fewer chapters.`));
    } finally {
      active.current = null;
      setJob(null);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="text-xl leading-tight">{label}</p>
        <p className="mt-1 text-sm text-muted">
          {files.length === 0
            ? "Those pictures are not in this browser anymore."
            : `${files.length} ${files.length === 1 ? "file" : "files"}, numbered in scan order with ComicInfo.xml + manifest.json.`}
        </p>
      </div>
      {framed ? (
        <p className="text-sm text-muted">
          This preview cannot write a folder. Use Pack a zip or Pack CBZ instead.
        </p>
      ) : (
        <p className="text-sm text-muted">
          Write into a new subfolder on this computer, or pack a portable ZIP or comic-reader CBZ archive.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {framed ? null : (
          <Button disabled={busy || files.length === 0} onClick={() => void chooseFolder()}>
            Choose a folder
          </Button>
        )}
        {canStream && job !== "zip64" &&
          <Button tone="quiet" disabled={busy || !files.length} onClick={() => void saveLargeArchive()}>Stream ZIP64</Button>
        }
        {job && <Button tone="quiet" onClick={() => active.current?.abort()}>
          {job === "folder" ? "Cancel folder save" : job === "zip64" ? "Cancel ZIP64" : "Cancel packing"}
        </Button>}
        {archiveHref ? (
          <a
            onClick={() => {
              recordExport({ title: label, format: archiveName.endsWith(".cbz") ? "CBZ" : "ZIP", count: files.length, outcome: "requested" });
              setNote("Download requested. Check your downloads for the saved file.");
            }}
            href={archiveHref}
            download={archiveName}
            className="inline-flex h-11 items-center justify-center rounded-md border border-brass bg-brass px-4 text-sm font-medium text-on-accent hover:opacity-90"
          >
            {archiveName.endsWith(".cbz") ? "Save CBZ" : "Save zip"}
          </a>
        ) : (
          <>
            <Button tone="quiet" disabled={busy || files.length === 0} onClick={() => void packArchive("zip")}>
              Pack a zip
            </Button>
            <Button tone="quiet" disabled={busy || files.length === 0} onClick={() => void packArchive("cbz")}>
              Pack CBZ
            </Button>
          </>
        )}
      </div>
      {canStream && <p className="text-sm text-muted">Stream ZIP64 writes directly to a file for large sets. Check that your reader supports ZIP64.</p>}
      {note ? <p role="status" className="text-sm text-muted">{note}</p> : null}
    </div>
  );
}

