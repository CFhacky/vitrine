// VITRINE_BROWSER=webkit node scripts/restore-browser.mjs --pdf-editions
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";

export async function restorePdfEditions(tab, restart) {
  const pdf = await PDFDocument.create();
  for (const caption of ["Top", "Bottom"]) pdf.addPage().drawText(caption);
  const bytes = Array.from(await pdf.save());
  await tab.evaluate(async (bytes) => {
    const api = window.vitrine;
    await api.bootCabinet();
    const source = new Blob([Uint8Array.from(bytes)], { type: "application/pdf" });
    async function digest(blob) {
      const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
    }
    const hash = await digest(source);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 40;
    const ctx = canvas.getContext("2d");
    async function image(color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 40, 40);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      return { blob, mime: blob.type, width: 40, height: 40, sourceDigest: await digest(blob) };
    }
    const images = [await image("red"), await image("blue")];
    // Importing the same bytes under two chapter labels produces different
    // sourcePage keys. Each chapter keeps its own original on the first page.
    for (const title of ["Chapter 2", "Chapter 10"]) {
      const sourcePage = "archive://local/" + hash + "/" + encodeURIComponent(title);
      await api.addPiecesBatch(
        images.map((data, i) => ({
          ...data,
          shelfId: "unsorted",
          title,
          artist: "",
          tags: ["PDF render"],
          notes: "",
          host: "This device",
          sourcePage,
          imageUrl: sourcePage + "/" + (i + 1),
          ...(!i && { pdfSource: { blob: source, name: title + ".pdf", digest: hash } }),
        })),
      );
    }
    async function backup(base) {
      const { pages, shelves } = await api.readRawCabinet();
      return api.encodeBackup(
        { pages, shelves, journal: await api.readImportArchive(), preferences: {} },
        base,
      );
    }
    const full = await backup();
    const originals = [];
    for (const p of api.getCabinetSnapshot().pieces.filter((p) => p.title === "Chapter 2")) {
      const { piece, blob } = await api.captureOriginal(p, api.pieceBlob(p.id));
      originals.push({ ...piece, blob });
    }
    const spread = { ...originals[0], ...(await image("purple")), originals };
    delete spread.pdfSource;
    await api.addPiecesBatch(
      [spread],
      originals.map((p) => p.id),
    );
    const copy = await api.decodeBackup(await backup(full), full);
    await api.clearAllPieces();
    await api.restoreCabinetCopy(copy, []);
  }, bytes);
  tab = await restart();
  const retained = await tab.evaluate(async () => {
    const api = window.vitrine;
    await api.bootCabinet();
    const { pieces } = api.getCabinetSnapshot();
    const spread = pieces.find((p) => p.originals);
    const undo = await api.captureOriginal(spread, api.pieceBlob(spread.id));
    await api.removePiece(spread.id);
    await api.restorePieces([undo]);
    await api.removePieces(pieces.filter((p) => p.title === "Chapter 10").map((p) => p.id));
    const [page] = (await api.readRawCabinet()).pages;
    return page.originals[0].pdfSource?.name;
  });
  assert.equal(
    retained,
    "Chapter 2.pdf",
    "Undo lost the nested PDF when the other edition was deleted",
  );
  tab = await restart();
  const result = await tab.evaluate(async () => {
    const api = window.vitrine;
    await api.bootCabinet();
    const [spread] = api.getCabinetSnapshot().pieces;
    window.savedSpread = await api.captureOriginal(spread, api.pieceBlob(spread.id));
    const split = [];
    for (const { blob, ...piece } of spread.originals)
      split.push(await api.captureOriginal(piece, blob));
    await api.restorePieces(split, [spread.id]);
    await api.removePiece(split[0].piece.id);
    await api.restorePieces([split[0]]);
    const { pages } = await api.readRawCabinet();
    const owners = pages.filter((p) => p.pdfSource);
    return {
      pages: pages.length,
      owners: owners.length,
      inherited: owners[0]?.id === split[1].piece.id,
      bytes:
        owners.length && Array.from(new Uint8Array(await owners[0].pdfSource.blob.arrayBuffer())),
    };
  });
  assert.deepEqual(result, { pages: 2, owners: 1, inherited: true, bytes });
  // Move the first render to a different shelf. A reimport skips that page,
  // then supplies the missing second render without another PDF attachment.
  const afterUndo = await tab.evaluate(async () => {
    const api = window.vitrine;
    const { id: shelfId } = await api.addShelf("Reimport");
    const { pages } = await api.readRawCabinet();
    const owner = pages.find((p) => p.pdfSource);
    const first = pages.find((p) => !p.pdfSource);
    await api.movePieces([first.id], shelfId);
    const second = { ...owner, shelfId };
    delete second.pdfSource;
    const imported = await api.addPiecesBatch([
      { ...first, shelfId, pdfSource: owner.pdfSource },
      second,
    ]);
    if (imported.length !== 1 || imported[0].pdfSource)
      throw Error("Reimport did not skip the moved first page");
    const undo = [];
    for (const piece of api
      .getCabinetSnapshot()
      .pieces.filter((p) => p.shelfId === shelfId)
      .sort((a, b) => a.imageUrl.localeCompare(b.imageUrl)))
      undo.push(await api.captureOriginal(piece, api.pieceBlob(piece.id)));
    const { piece, blob } = window.savedSpread;
    const [joined] = await api.addPiecesBatch(
      [
        {
          ...piece,
          shelfId,
          blob,
          originals: undo.map((row) => ({ ...row.piece, blob: row.blob })),
        },
      ],
      undo.map((row) => row.piece.id),
    );
    // Deleting the last owner hands the PDF to a nested original in the join.
    // Undo deletion, then Undo stitch using the pre-transfer Undo stack.
    const donor = await api.captureOriginal(
      api.getCabinetSnapshot().pieces.find((p) => p.id === owner.id),
      api.pieceBlob(owner.id),
    );
    await api.removePiece(owner.id);
    await api.restorePieces([donor]);
    const transferred = api.getCabinetSnapshot().pieces.find((p) => p.id === joined.id);
    if (!transferred.originals.some((p) => p.pdfSource))
      throw Error("No PDF was inherited by the spread");
    // An incomplete Undo stack must not discard the omitted original.
    try {
      await api.restorePieces(undo.slice(1), [joined.id]);
      throw Error("Incomplete split succeeded");
    } catch (error) {
      if (!error.message.includes("Missing original")) throw error;
    }
    await api.restorePieces(undo, [joined.id]);
    const { pages: active, shelves } = await api.readRawCabinet();
    const full = await api.encodeBackup({
      pages: active,
      shelves,
      journal: await api.readImportArchive(),
      preferences: {},
    });
    const final = await api.decodeBackup(full);
    const attached = final.pages.filter((p) => p.pdfSource);
    return {
      pages: final.pages.length,
      onShelf: final.pages.filter((p) => p.shelfId === shelfId).length,
      owners: attached.length,
      bytes:
        attached.length &&
        Array.from(new Uint8Array(await attached[0].pdfSource.blob.arrayBuffer())),
    };
  });
  assert.equal(afterUndo.owners, 1, "Undo stitch discarded the inherited PDF");
  assert.deepEqual(afterUndo, { pages: 3, onShelf: 2, owners: 1, bytes });
  console.log(
    "PASS moved shelf, partial reimport and Undo deletion then Undo stitch retained the inherited PDF.",
  );
  console.log(
    "PASS full and delta PDF restore, separate chapter sources, nested Undo, split and one byte-identical inherited original across three launches.",
  );
}
