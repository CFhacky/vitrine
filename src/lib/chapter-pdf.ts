import { PDFDocument } from "pdf-lib";

export type PdfPage = { bytes: Uint8Array; mime: string };

/** One image per page, page sized to the image. Public: Hopding/pdf-lib. */
export async function chapterPdf(pages: PdfPage[]): Promise<Blob> {
  const doc = await PDFDocument.create();
  for (const page of pages) {
    const mime = page.mime.toLowerCase();
    const image = mime.includes("png") ? await doc.embedPng(page.bytes) : await doc.embedJpg(page.bytes);
    const sheet = doc.addPage([image.width, image.height]);
    sheet.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  const saved = await doc.save();
  return new Blob([saved.slice()], { type: "application/pdf" });
}
