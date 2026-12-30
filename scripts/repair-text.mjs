// VITRINE_BROWSER=chromium node scripts/restore-browser.mjs --text-history
// One source profile and two independent target profiles. Layer content
// is deterministic. Real recognition is covered by ocr-browser.mjs.
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";

export async function captureLayers(open) {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Original");
  const tab = await open();
  return tab.evaluate(
    async (pdf) => {
      const api = window.vitrine;
      await api.bootCabinet();
      async function digest(blob) {
        const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
      }
      async function image(color) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 64, 64);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve));
        return new File([blob], "image.png", { type: "image/png" });
      }
      async function encode(base) {
        const { shelves, pages } = await api.readRawCabinet();
        return api.encodeBackup(
          { shelves, pages, preferences: {}, journal: { jobs: [], quarantine: [] } },
          base,
        );
      }
      const layer = (source, digest, text) => ({
        source,
        digest,
        boxes: [{ text, x: 0, y: 0, w: 1, h: 1 }],
      });
      const original = new Blob([Uint8Array.from(pdf)], { type: "application/pdf" });
      const pdfSource = { blob: original, name: "sample.pdf", digest: await digest(original) };
      const blob = await image("red");
      const sourceDigest = await digest(blob);
      const page = await api.addPiece({
        blob,
        width: 64,
        height: 64,
        mime: blob.type,
        sourceDigest,
        pdfSource,
        title: "Repair",
        shelfId: "unsorted",
        order: 0,
        notes: "",
        artist: "",
        tags: [],
        sourcePage: "",
        imageUrl: "",
        host: "",
        pageText: layer("pdf", sourceDigest, "Original"),
      });
      const current = () => api.getCabinetSnapshot().pieces[0];
      const base = await encode();
      const layers = [page.pageText];
      for (const color of ["blue", "green"]) {
        await api.replaceDamagedImage(current(), current().sourceDigest, await image(color));
        const text = layer("ocr", current().sourceDigest, color);
        await api.savePageText(current(), text);
        layers.push(text);
      }
      const bytes = async (file) => Array.from(new Uint8Array(await file.arrayBuffer()));
      return {
        id: page.id,
        layers,
        pdfDigest: pdfSource.digest,
        base: await bytes(base),
        full: await bytes(await encode()),
        delta: await bytes(await encode(base)),
      };
    },
    Array.from(await pdf.save()),
  );
}

export async function restoreLayers(open, archive, kind) {
  const tab = await open();
  await tab.evaluate(
    async ({ file, base }) => {
      const api = window.vitrine;
      const blob = (data) => new Blob([Uint8Array.from(data)]);
      const copy = await api.decodeBackup(blob(file), base ? blob(base) : undefined);
      await api.restoreCabinetCopy(copy, []);
    },
    { file: archive[kind], base: kind === "delta" ? archive.base : null },
  );
  await tab.close();
  for (let i = archive.layers.length - 1; i >= 0; i--) {
    const check = await open();
    const result = await check.evaluate(async () => {
      const api = window.vitrine;
      await api.recoverInterruptedRestore();
      await api.bootCabinet();
      const {
        pages: [page],
        issues,
      } = await api.readRawCabinet();
      async function digest(blob) {
        const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
      }
      const result = {
        id: page.id,
        issues,
        source: page.sourceDigest,
        actual: await digest(page.blob),
        pdf: await digest(page.pdfSource.blob),
        layers: [...(page.imageHistory ?? []).map((row) => row.pageText), page.pageText],
      };
      if (page.imageRevision) await api.undoImageReplacement(page);
      return result;
    });
    await check.close();
    assert.deepEqual(result, {
      id: archive.id,
      issues: [],
      source: archive.layers[i].digest,
      actual: archive.layers[i].digest,
      pdf: archive.pdfDigest,
      layers: archive.layers.slice(0, i + 1),
    });
  }
  console.log(
    "PASS",
    kind,
    "restore and two Undos preserved image digests, PDF and all three text layers.",
  );
}
