import { ExportIssue } from "./export-issue.ts";
import { PDFDocument, PDFHexString, PDFName, type PDFImage } from "pdf-lib";
import { printPlacement, type PrintPreset } from "./print-layout.ts";
import { publicationJpeg, orientPlacement } from "./jpeg-publication.ts";
import { sniffImageMime } from "./image-probe.ts";

export type PdfPage = { chapter?: string; bytes: Uint8Array; mime: string };
export type PdfOptions = { title?: string; print?: PrintPreset; maxWidth?: number; jpegQuality?: number };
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
  const bitmap = await createImageBitmap(new Blob([blobBytes(bytes)], { type: mime || "image/webp" }));
  const canvas = document.createElement("canvas");
  try {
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
    if (!blob) throw new ExportIssue("Could not convert image for PDF.");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

async function embedJpeg(doc: PDFDocument, bytes: Uint8Array) {
  const { data, orientation } = publicationJpeg(bytes);
  return { image: await doc.embedJpg(data), orientation };
}

async function embedPageImage(
  doc: PDFDocument,
  page: PdfPage,
  convertToJpeg: JpegConverter,
  options?: PdfOptions,
): Promise<{ image: PDFImage; orientation: number }> {
  const detected = sniffImageMime(page.bytes) ?? page.mime.toLowerCase();
  const forceResize = Boolean(options?.maxWidth && options.maxWidth > 0 && typeof createImageBitmap === "function");

  if (!forceResize) {
    if (detected.includes("png")) {
      try {
        return { image: await doc.embedPng(page.bytes), orientation: 1 };
      } catch {
        const jpg = await convertToJpeg(page.bytes, "image/png", options);
        return embedJpeg(doc, jpg);
      }
    }
    if (detected.includes("jpeg") || detected.includes("jpg")) {
      try {
        return await embedJpeg(doc, page.bytes);
      } catch {
        const jpg = await convertToJpeg(page.bytes, "image/jpeg", options);
        return embedJpeg(doc, jpg);
      }
    }
  }

  const jpg = await convertToJpeg(page.bytes, detected || "image/webp", options);
  return embedJpeg(doc, jpg);
}

/** One image per page, page sized to the image unless a print preset is given. Public: Hopding/pdf-lib. */
export async function chapterPdf(
  pages: Iterable<PdfPage> | AsyncIterable<PdfPage>,
  convertToJpeg: JpegConverter = browserToJpeg,
  options?: PdfOptions,
): Promise<Blob> {
  const doc = await PDFDocument.create();
  const entries: { index: number; label: string }[] = [];
  for await (const page of pages) {
    const index = doc.getPageCount();
    if (page.chapter) entries.push({ index, label: page.chapter });
    const { image, orientation } = await embedPageImage(doc, page, convertToJpeg, options);
    // pdf-lib clears its decoded PNG data after embedding. Do this before
    // loading another original instead of deferring every page until save.
    await image.embed();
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
  const saved = await doc.save();
  return new Blob([blobBytes(saved)], { type: "application/pdf" });
}

