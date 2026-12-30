// VITRINE_BROWSER=webkit node scripts/restore-browser.mjs --repair-cycles=8
// Two replacements followed by two Undo operations. Check every persisted
// byte against an independent inventory before and after each restart.
import { PDFDocument } from "pdf-lib";

export async function checkStorage(tab, cycle, count) {
  let pdf;
  if (!cycle) {
    const document = await PDFDocument.create();
    document.addPage().drawText("Vitrine synthetic repair");
    pdf = Array.from(await document.save());
  }
  const result = await tab.evaluate(
    async ({ cycle, count, pdf }) => {
      const api = window.vitrine;
      await api.bootCabinet();
      async function digest(blob) {
        const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
      }
      async function image(seed) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 512;
        const ctx = canvas.getContext("2d");
        const pixels = ctx.createImageData(512, 512);
        for (let i = 0; i < pixels.data.length; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
        }
        ctx.putImageData(pixels, 0, 0);
        return new Promise((resolve) => canvas.toBlob(resolve));
      }
      if (!cycle) {
        const blob = await image(1);
        const original = new Blob([new Uint8Array(pdf)], { type: "application/pdf" });
        const pdfSource = { blob: original, digest: await digest(original), name: "original.pdf" };
        const sourceDigest = await digest(blob);
        const [page] = await api.addPiecesBatch([
          {
            blob,
            pdfSource,
            sourceDigest,
            mime: blob.type,
            width: 512,
            height: 512,
            shelfId: "unsorted",
            title: "Repair",
            notes: "",
            artist: "",
            tags: [],
            sourcePage: "",
            imageUrl: "",
            host: "",
          },
        ]);
        localStorage.setItem(
          "repair",
          JSON.stringify({ id: page.id, pdf: pdfSource.digest, images: [sourceDigest] }),
        );
      }
      const expected = JSON.parse(localStorage.getItem("repair"));
      async function check(stage) {
        const { pages, issues } = await api.readRawCabinet();
        const page = pages[0];
        if (issues.length || pages.length !== 1 || page.id !== expected.id)
          throw Error(stage + " lost inventory");
        async function checkBlob(part, hash, label) {
          try {
            if (
              !part ||
              (part.sourceDigest ?? part.digest) !== hash ||
              (await digest(part.blob)) !== hash
            )
              throw Error("checksum mismatch");
          } catch (error) {
            throw Error(stage + " " + label + " " + error.message);
          }
        }
        await checkBlob(page, expected.images.at(-1), "image");
        await checkBlob(page.pdfSource, expected.pdf, "PDF");
        const history = page.imageHistory ?? [];
        if (history.length !== expected.images.length - 1) throw Error(stage + " lost history");
        for (const [i, part] of history.entries())
          await checkBlob(part, expected.images[i], "history " + i);
        return page;
      }
      const page = await check("start " + cycle);
      if (cycle < count) {
        if (cycle % 4 < 2) {
          const blob = await image(cycle + 2);
          await api.replaceDamagedImage(
            page,
            page.sourceDigest,
            new File([blob], "replacement.png", { type: blob.type }),
          );
          expected.images.push(await digest(blob));
        } else {
          await api.undoImageReplacement(page);
          expected.images.pop();
        }
        await check("end " + cycle);
        localStorage.setItem("repair", JSON.stringify(expected));
      }
      return { history: expected.images.length - 1 };
    },
    { cycle, count, pdf },
  );
  console.log("PASS repair cycle", cycle, result);
}
