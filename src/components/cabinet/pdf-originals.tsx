import { useMemo, useState } from "react";
import { pageDigest } from "@/lib/page-digest";
import { collectPdfOriginals } from "@/lib/pdf-retention";
import type { HeldPage } from "@/lib/import-journal";
import type { Piece } from "@/lib/cabinet-store";
import { Button } from "./button";

type Source = NonNullable<Piece["pdfSource"]>;

export function PdfOriginals({ pages, held }: { pages: Piece[]; held: Record<string, HeldPage[]> }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const originals = useMemo(() => collectPdfOriginals(pages, held), [pages, held]);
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
        Keep a separate copy before deleting pages or clearing held images.
        An original can still include pages deleted from the reader. Original documents may contain private information.
      </p>
      {[...originals.values()].map(({ source, heldOnly }) => (
        <div key={source.digest} className="flex flex-wrap gap-2 items-center my-2">
          <span className="min-w-0 break-words flex-1">
            {source.name}
            {heldOnly && <span className="block text-sm">Held for review</span>}
          </span>
          <Button disabled={busy} tone="quiet" onClick={() => void save(source)}>
            Save original PDF
          </Button>
        </div>
      ))}
      <p role="status">{note}</p>
    </details>
  );
}
