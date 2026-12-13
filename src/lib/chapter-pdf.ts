import { PDFDocument, type PDFImage } from "pdf-lib";
import { sniffImageMime } from "./image-probe.ts";

export type PdfPage = { bytes: Uint8Array; mime: string };
export type JpegConverter = (bytes: Uint8Array, mime: string) => Promise<Uint8Array>;

async function browserToJpeg(bytes: Uint8Array, mime: string): Promise<Uint8Array> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    throw new Error(`Unsupported PDF image format: ${mime}`);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const bitmap = await createImageBitmap(new Blob([copy], { type: mime || "image/webp" }));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, bitmap.width);
    canvas.height = Math.max(1, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D context is unavailable.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) throw new Error("Could not convert image for PDF.");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

async function embedPageImage(
  doc: PDFDocument,
  page: PdfPage,
  convertToJpeg: JpegConverter,
): Promise<PDFImage> {
  const detected = sniffImageMime(page.bytes) ?? page.mime.toLowerCase();
  if (detected.includes("png")) {
    try {
      return await doc.embedPng(page.bytes);
    } catch {
      const jpg = await convertToJpeg(page.bytes, "image/png");
      return doc.embedJpg(jpg);
    }
  }
  if (detected.includes("jpeg") || detected.includes("jpg")) {
    try {
      return await doc.embedJpg(page.bytes);
    } catch {
      const jpg = await convertToJpeg(page.bytes, "image/jpeg");
      return doc.embedJpg(jpg);
    }
  }
  const jpg = await convertToJpeg(page.bytes, detected || "image/webp");
  return doc.embedJpg(jpg);
}

/** One image per page, page sized to the image. Public: Hopding/pdf-lib. */
export async function chapterPdf(
  pages: PdfPage[],
  convertToJpeg: JpegConverter = browserToJpeg,
): Promise<Blob> {
  const doc = await PDFDocument.create();
  for (const page of pages) {
    const image = await embedPageImage(doc, page, convertToJpeg);
    const sheet = doc.addPage([image.width, image.height]);
    sheet.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  const saved = await doc.save();
  return new Blob([saved.slice()], { type: "application/pdf" });
}
