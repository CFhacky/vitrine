import { useEffect, useState } from "react";
import { Button } from "@/components/cabinet/button";
import { pickDirectory, writeDirectory, zipDownloadName, zipStored, type NamedFile } from "@/lib/export-set";

export function SaveDesk({
  label,
  files,
  framed = false,
}: {
  label: string;
  files: NamedFile[];
  framed?: boolean;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [zipHref, setZipHref] = useState<string | null>(null);
  const zipName = zipDownloadName(label);

  useEffect(() => {
    setZipHref(null);
    setNote("");
  }, [files]);

  useEffect(() => {
    return () => {
      if (zipHref) URL.revokeObjectURL(zipHref);
    };
  }, [zipHref]);

  async function chooseFolder() {
    if (files.length === 0 || busy) return;
    setNote("");
    let directory: Awaited<ReturnType<typeof pickDirectory>>;
    try {
      directory = await pickDirectory();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setNote(error instanceof Error ? error.message : "Could not open a folder.");
      return;
    }
    setBusy(true);
    try {
      await writeDirectory(directory, files, (done, total) => setNote(`Writing ${done} of ${total}`));
      setNote(`Wrote ${files.length} files into the folder, in scan order.`);
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Could not write that folder.");
    } finally {
      setBusy(false);
    }
  }

  async function packZip() {
    if (files.length === 0 || busy) return;
    setBusy(true);
    setNote("Packing the zip…");
    try {
      const blob = await zipStored(files);
      const href = URL.createObjectURL(blob);
      setZipHref((current) => {
        if (current) URL.revokeObjectURL(current);
        return href;
      });
      setNote("The zip is packed. Press Save zip. Then unzip it into a folder.");
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Could not pack that zip.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="text-xl leading-tight">{label}</p>
        <p className="mt-1 text-sm text-muted">
          {files.length === 0
            ? "Those pictures are not in this browser anymore."
            : `${files.length} ${files.length === 1 ? "picture" : "pictures"}, numbered in scan order.`}
        </p>
      </div>
      {framed ? (
        <p className="text-sm text-muted">
          This preview cannot write a folder. Use the save window. If it did not open, pack a zip here and press Save zip.
        </p>
      ) : (
        <p className="text-sm text-muted">
          Choose a folder on this computer. The pictures are written as separate files, in the order they were scanned.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {framed ? null : (
          <Button disabled={busy || files.length === 0} onClick={() => void chooseFolder()}>
            {busy && !zipHref ? note || "Writing" : "Choose a folder"}
          </Button>
        )}
        {zipHref ? (
          <a
            href={zipHref}
            download={zipName}
            className="inline-flex h-11 items-center justify-center rounded-md border border-line bg-surface px-4 text-sm font-medium text-fg hover:border-brass"
          >
            Save zip
          </a>
        ) : (
          <Button tone="quiet" disabled={busy || files.length === 0} onClick={() => void packZip()}>
            Pack a zip
          </Button>
        )}
      </div>
      {note ? <p className="text-sm text-muted">{note}</p> : null}
    </div>
  );
}
