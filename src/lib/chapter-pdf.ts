import { ExportIssue } from "./export-issue.ts";
import { PDFDocument, PDFHexString, PDFName, type PDFImage } from "pdf-lib";
import { printPlacement, type PrintPreset } from "./print-layout.ts";
import { publicationJpeg, orientPlacement } from "./jpeg-publication.ts";
import { sniffImageMime } from "./image-probe.ts";

export type PdfPage = { chapter?: string; bytes: Uint8Array; mime: string };
export type PdfOptions = { signal?: AbortSignal; title?: string; print?: PrintPreset; maxWidth?: number; jpegQuality?: number };
export type JpegConverter = (bytes: Uint8Array, mime: string, options?: PdfOptions) => Promise<Uint8Array>;

// Blob snapshots its input. Keep the exact range of a pdf-lib or image
// view without allocating an extra full copy ahead of the constructor.
function blobBytes(bytes: Uint8Array) {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}

async function browserToJpeg(bytes: Uint8Array, mime: string, options?: PdfOptions): Promise<Uint8Array> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    throw new Error(`Unsupported PDF image format: ${mime}`);
  }
  options?.signal?.throwIfAborted();
  const bitmap = await createImageBitmap(new Blob([blobBytes(bytes)], { type: mime || "image/webp" }));
  const canvas = document.createElement("canvas");
  try {
    options?.signal?.throwIfAborted();
    const maxWidth = options?.maxWidth && options.maxWidth > 0 ? options.maxWidth : 0;
    const scale = maxWidth > 0 && bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new ExportIssue("Canvas 2D context is unavailable.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = scale < 1;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    const quality = options?.jpegQuality ?? 0.9;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    options?.signal?.throwIfAborted();
    if (!blob) throw new ExportIssue("Could not convert image for PDF.");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

async function embedPageImage(
  doc: PDFDocument,
  page: PdfPage,
  convertToJpeg: JpegConverter,
  options?: PdfOptions,
): Promise<{ image: PDFImage; orientation: number }> {
  const detected = sniffImageMime(page.bytes) ?? page.mime.toLowerCase();
  const forceResize = Boolean(options?.maxWidth && options.maxWidth > 0 && typeof createImageBitmap === "function");

  async function embedJpeg(bytes: Uint8Array) {
    options?.signal?.throwIfAborted();
    // pdf-lib reads JPEG dimensions from the start of the backing buffer.
    // Give it only the selected view, keeping ordinary full arrays zero-copy.
    const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
    const { data, orientation } = publicationJpeg(whole ? bytes : new Uint8Array(bytes));
    return { image: await doc.embedJpg(data), orientation };
  }

  async function convert(mime: string) {
    options?.signal?.throwIfAborted();
    return embedJpeg(await convertToJpeg(page.bytes, mime, options));
  }

  if (!forceResize) {
    if (detected.includes("png")) {
      try {
        return { image: await doc.embedPng(page.bytes), orientation: 1 };
      } catch {
        return convert("image/png");
      }
    }
    if (detected.includes("jpeg") || detected.includes("jpg")) {
      try {
        return await embedJpeg(page.bytes);
      } catch {
        return convert("image/jpeg");
      }
    }
  }
  return convert(detected || "image/webp");
}

/** One image per page, page sized to the image unless a print preset is given. Public: Hopding/pdf-lib. */
export async function chapterPdf(
  pages: Iterable<PdfPage> | AsyncIterable<PdfPage>,
  convertToJpeg: JpegConverter = browserToJpeg,
  options?: PdfOptions,
): Promise<Blob> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const doc = await PDFDocument.create();
  const entries: { index: number; label: string }[] = [];
  for await (const page of pages) {
    // A stop can arrive while the iterator is reading the next image.
    signal?.throwIfAborted();
    const index = doc.getPageCount();
    if (page.chapter) entries.push({ index, label: page.chapter });
    const { image, orientation } = await embedPageImage(doc, page, convertToJpeg, options);
    // pdf-lib clears its decoded PNG data after embedding. Do this before
    // loading another original instead of deferring every page until save.
    signal?.throwIfAborted();
    await image.embed();
    signal?.throwIfAborted();
    const { width, height } = image;
    const { sheetWidth, sheetHeight, draw } = orientation >= 5
      ? printPlacement(height, width, options?.print, index)
      : printPlacement(width, height, options?.print, index);
    const sheet = doc.addPage([sheetWidth, sheetHeight]);
    sheet.drawImage(image, orientPlacement(draw, orientation));
  }
  if (options?.title) doc.setTitle(options.title);
  if (entries.length) {
    const root = doc.context.nextRef();
    const refs = entries.map(() => doc.context.nextRef());
    entries.forEach(({index,label}, i) => {
      doc.context.assign(refs[i],doc.context.obj({
        Title: PDFHexString.fromText(label),
        Parent: root,
        ...(i ? {Prev: refs[i-1]} : {}),
        ...(i+1 < entries.length ? {Next: refs[i+1]} : {}),
        Dest: [doc.getPage(index).ref, PDFName.of("Fit")],
      }));
    });
    doc.context.assign(root,doc.context.obj({
      Type: "Outlines", Count: refs.length, First: refs[0], Last: refs[refs.length-1],
    }));
    doc.catalog.set(PDFName.of("Outlines"),root);
  }
  signal?.throwIfAborted();
  const saved = await doc.save();
  signal?.throwIfAborted();
  return new Blob([blobBytes(saved)], { type: "application/pdf" });
}
