// VITRINE_BROWSER=webkit node scripts/restore-browser.mjs --repair-cycles=8
// Add --round-trip to batch-tag 24 distinct pages and restore the edited
// cabinet from a full and incremental pair before each restart. Exercise
// legacy and protected archive versions with deterministic text layers.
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
    async ({ cycle, count, pdf, roundTrip }) => {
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
      const layer = (hash, depth) => ({
        digest: hash,
        source: depth ? "ocr" : "pdf",
        boxes: [{ text: depth ? "Repair " + depth : "Vitrine synthetic repair", x: 0, y: 0, w: 1, h: 1 }],
      });
      if (!cycle) {
        const blob = await image(1);
        const original = new Blob([new Uint8Array(pdf)], { type: "application/pdf" });
        const pdfSource = { blob: original, digest: await digest(original), name: "original.pdf" };
        const sourceDigest = await digest(blob);
        const inputs = [
          {
            blob,
            order: 0,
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
        ];
        if (roundTrip) {
          for (let order = 1; order < 24; order++) {
            const blob = await image(100 + order);
            inputs.push({
              ...inputs[0],
              order,
              title: "Plate " + order,
              blob,
              pdfSource: undefined,
              sourceDigest: await digest(blob),
            });
          }
          if (new Set(inputs.map((row) => row.sourceDigest)).size !== 24)
            throw Error("Duplicate fixture images");
        }
        if (roundTrip) inputs[0].pageText = layer(sourceDigest, 0);
        const [page, ...others] = await api.addPiecesBatch(inputs);
        localStorage.setItem(
          "repair",
          JSON.stringify({
            id: page.id,
            pdf: pdfSource.digest,
            images: [sourceDigest],
            others: others.map((row) => [row.id, row.sourceDigest]),
          }),
        );
      }
      const expected = JSON.parse(localStorage.getItem("repair"));
      const tagLimit = 12;
      async function check(stage, tags) {
        const { pages, issues } = await api.readRawCabinet();
        pages.sort((a, b) => a.order - b.order);
        const page = pages[0];
        if (issues.length || pages.length !== (roundTrip ? 24 : 1) || page.id !== expected.id)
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
        if (roundTrip) {
          for (const [depth, row] of [...history, page].entries()) {
            const text = layer(expected.images[depth], depth);
            if (JSON.stringify(row.pageText) !== JSON.stringify(text))
              throw Error(stage + " changed text at depth " + depth);
          }
          const visible = await createImageBitmap(api.pieceBlob(page.id));
          if (visible.width !== 512 || visible.height !== 512)
            throw Error(stage + " invalid image dimensions");
          visible.close();
          for (const [i, row] of pages.entries()) {
            if (
              row.order !== i ||
              row.tags.length !== Math.min(tags, tagLimit) ||
              row.tags.some((tag, index) => tag !== "run-" + index)
            )
              throw Error(stage + " lost page order or tags at " + i);
            if (!i) continue;
            const [id, hash] = expected.others[i - 1];
            if (row.id !== id) throw Error(stage + " changed identity at " + i);
            await checkBlob(row, hash, "plate " + i);
          }
        }
        return page;
      }
      async function backup(base) {
        const { pages, shelves } = await api.readRawCabinet();
        const journal = await api.readImportArchive();
        const archive = await api.encodeBackup({ pages, shelves, journal, preferences: {} }, base);
        const size = new DataView(await archive.slice(0, 4).arrayBuffer()).getUint32(0);
        const { format } = JSON.parse(await archive.slice(68, 68 + size).text());
        // Every delta either adds revision text or depends on a v2 base.
        const required = base ? "vitrine-delta-2" : expected.images.length === 1 ? "vitrine-1" : "vitrine-2";
        if (format !== required) throw Error("Expected " + required + ", got " + format);
        return archive;
      }
      const page = await check("start " + cycle, cycle);
      const result = { pages: expected.others.length + 1 };
      if (cycle < count) {
        const full = roundTrip && (await backup());
        let payload = 0;
        if (cycle % 4 < 2) {
          const blob = await image(cycle + 2);
          await api.replaceDamagedImage(
            page,
            page.sourceDigest,
            new File([blob], "replacement.png", { type: blob.type }),
          );
          expected.images.push(await digest(blob));
          if (roundTrip) {
            const current = api.getCabinetSnapshot().pieces.find(row => row.id === page.id);
            await api.savePageText(current, layer(expected.images.at(-1), expected.images.length - 1));
          }
          payload = blob.size;
        } else {
          await api.undoImageReplacement(page);
          expected.images.pop();
        }
        if (roundTrip) {
          const ids = [page.id, ...expected.others.map(([id]) => id)];
          if (cycle < tagLimit) await api.tagPieces(ids, "run-" + cycle);
          const delta = await backup(full);
          const index = new DataView(await delta.slice(0, 4).arrayBuffer()).getUint32(0);
          if (delta.size !== 68 + index + payload)
            throw Error("Delta should contain just the new repair or no payload after Undo");
          const copy = await api.decodeBackup(delta, full);
          // The original cabinet lives only in this synthetic profile. Verify
          // the decoded pair is independent of every prior IndexedDB Blob.
          await api.clearAllPieces();
          await api.restoreCabinetCopy(copy, []);
          await api.refreshForImport();
          result.full = full.size;
          result.delta = delta.size;
        }
        await check("end " + cycle, cycle + 1);
        localStorage.setItem("repair", JSON.stringify(expected));
      }
      return { ...result, history: expected.images.length - 1 };
    },
    { cycle, count, pdf, roundTrip: process.argv.includes("--round-trip") },
  );
  console.log("PASS repair cycle", cycle, result);
}
