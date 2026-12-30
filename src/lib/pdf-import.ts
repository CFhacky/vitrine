import { readPart } from "./read-part.ts";
import { readImportData } from "./book-import";
import { addTextBox, type TextBox } from "./page-text";
import { Util, getDocument, GlobalWorkerOptions, AnnotationMode } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { saveLocalBook, type PieceInput } from "./cabinet-store";
import { chapterLabel, seriesTitle } from "./library";
import { pageDigest } from "./page-digest";

const MiB = 1024 * 1024;

// Read local bytes only. Keep scripts, dynamic forms and external codecs off.
export async function importPdf(
  file: File,
  signal: AbortSignal,
  progress: (page: number, total: number) => void,
) {
  if (!file.size || file.size > 128 * MiB) throw Error("Choose a PDF up to 128 MiB.");
  const data = await readImportData(() => readPart(file, file, signal), signal);
  if (!new TextDecoder().decode(data.slice(0, 1024)).includes("%PDF-"))
    throw Error("Invalid PDF header.");
  const original = new Blob([data], { type: "application/pdf" });
  const digest = await pageDigest(original);
  signal.throwIfAborted();
  GlobalWorkerOptions.workerSrc = worker;
  const loader = getDocument({
    data,
    stopAtErrors: true,
    useWasm: false,
    useWorkerFetch: false,
    enableXfa: false,
    disableWorkerRendering: true,
    useSystemFonts: true,
    canvasMaxAreaInBytes: 48 * MiB,
  });
  // Destroying PDF.js while awaiting a page or text stream can leave that
  // request pending. Cancel the render itself and release the worker once,
  // after the caller has stopped waiting on it.
  async function waitForPdf<T>(request: Promise<T>, cancel?: () => void): Promise<T> {
    let stop: () => void;
    const aborted = new Promise<never>((_, reject) => {
      stop = () => {
        reject(signal.reason);
        cancel?.();
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([request, aborted]);
    } finally {
      signal.removeEventListener("abort", stop!);
    }
  }
  const pages: Omit<PieceInput, "shelfId">[] = [];
  const base = file.name.replace(/\.pdf$/i, "").trim() || "PDF book";
  const label = chapterLabel(base) ?? "Chapter 1";
  const sourcePage = "archive://local/" + digest + "/" + encodeURIComponent(label);
  let totalBytes = 0;
  try {
    const pdf = await waitForPdf(loader.promise);
    if (!pdf.numPages || pdf.numPages > 300) throw Error("Choose a PDF with 1–300 pages.");
    for (let i = 1; i <= pdf.numPages; i++) {
      signal.throwIfAborted();
      progress(i, pdf.numPages);
      signal.throwIfAborted();
      const page = await waitForPdf(pdf.getPage(i));
      const canvas = document.createElement("canvas");
      try {
        const size = page.getViewport({ scale: 1 });
        const scale = Math.min(
          2,
          6000 / size.width,
          6000 / size.height,
          Math.sqrt(12_000_000 / (size.width * size.height)),
        );
        if (!Number.isFinite(scale) || scale <= 0) throw Error("Invalid PDF page size.");
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        if (!canvas.width || !canvas.height) throw Error("Invalid PDF page dimensions.");
        const render = page.render({
          canvas,
          viewport,
          annotationMode: AnnotationMode.DISABLE,
          background: "#fff",
        });
        await waitForPdf(render.promise, () => render.cancel());
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/png"),
        );
        signal.throwIfAborted();
        if (!blob?.size || blob.size > 32 * MiB)
          throw Error("PDF page output exceeds 32 MiB or cannot be encoded.");
        totalBytes += blob.size;
        if (totalBytes > 256 * MiB)
          throw Error("Rendered pages exceed 256 MiB. Use a smaller PDF.");
        // Text is optional. Keep a usable render even when an embedded font
        // lacks Unicode mapping or the text stream cannot be decoded.
        const boxes: TextBox[] = [];
        const content = await waitForPdf(page.getTextContent().catch(() => null));
        for (const item of content?.items ?? []) {
          if (boxes.length === 5000) break;
          if (!("str" in item) || !item.str.trim()) continue;
          const [a, b, c, d, x, y] = Util.transform(viewport.transform, item.transform);
          const len = Math.hypot(a, b);
          if (!len) continue;
          const dx = (a / len) * item.width * viewport.scale,
            dy = (b / len) * item.width * viewport.scale;
          const xs = [x, x + dx, x + c, x + c + dx],
            ys = [y, y + dy, y + d, y + d + dy];
          addTextBox(
            boxes,
            item.str,
            Math.min(...xs) / canvas.width,
            Math.min(...ys) / canvas.height,
            Math.max(...xs) / canvas.width,
            Math.max(...ys) / canvas.height,
          );
        }
        const sourceDigest = await pageDigest(blob);
        pages.push({
          title: label + " Page " + i,
          artist: "",
          notes: "Rendered from PDF page " + i,
          sourcePage,
          imageUrl: sourcePage + "/" + i,
          host: "This device",
          tags: ["local", "PDF render"],
          order: i,
          width: canvas.width,
          height: canvas.height,
          mime: blob.type,
          blob,
          sourceDigest,
          ...(boxes.length
            ? { pageText: { digest: sourceDigest, source: "pdf" as const, boxes } }
            : {}),
          ...(i === 1 ? { pdfSource: { blob: original, name: file.name, digest } } : {}),
        });
      } finally {
        canvas.width = canvas.height = 0;
        page.cleanup();
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === "PasswordException")
      throw Error("Password-protected PDFs cannot be imported.");
    throw error;
  } finally {
    await loader.destroy().catch(() => {});
  }
  // Do not change the cabinet until every page has rendered successfully.
  signal.throwIfAborted();
  const title = seriesTitle(base) || base;
  const { shelf, added: saved } = await saveLocalBook(
    title.toLowerCase() === "unsorted" ? "Unsorted (PDF)" : title, pages, signal,
  );
  return {
    title: shelf.name,
    chapters: 1,
    saved: saved.length,
    skipped: pages.length - saved.length,
  };
}
