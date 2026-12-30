import { useState } from "react";
import { pageDigest } from "@/lib/page-digest";
import type { Piece } from "@/lib/cabinet-store";
import { Button } from "./button";

type Source = NonNullable<Piece["pdfSource"]>;

export function PdfOriginals({ pages }: { pages: Piece[] }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const originals = new Map<string, Source>();
  const visit = (page: Piece) => {
    if (page.pdfSource) originals.set(page.pdfSource.digest, page.pdfSource);
    page.originals?.forEach(visit);
  };
  pages.forEach(visit);
  if (!originals.size) return null;
  async function save(source: Source) {
    setBusy(true);
    setNote("Checking original…");
    try {
      if ((await pageDigest(source.blob)) !== source.digest)
        throw Error("Original PDF checksum mismatch.");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(source.blob);
      a.download = "Vitrine-" + source.digest.slice(0, 12) + ".pdf";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      setNote("Original PDF download requested.");
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Could not read PDF.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary className="cursor-pointer">Original PDFs ({originals.size})</summary>
      <p className="text-sm my-2">
        Keep a separate copy. Deleting the last rendered page removes the attached PDF.
        An original can still include pages deleted from the reader. Original documents may contain private information.
      </p>
      {[...originals.values()].map((source) => (
        <div key={source.digest} className="flex flex-wrap gap-2 items-center my-2">
          <span className="min-w-0 break-words flex-1">{source.name}</span>
          <Button disabled={busy} tone="quiet" onClick={() => void save(source)}>
            Save original PDF
          </Button>
        </div>
      ))}
      <p role="status">{note}</p>
    </details>
  );
}
