// A repeatable clear must release the files behind both image stores.
// Use a second transaction and a cold launch to distinguish logical
// deletion from WebKit retaining the removed files in its profile.
import assert from "node:assert/strict";

export async function exerciseClear(tab, stage) {
  const report = await tab.evaluate(async (stage) => {
    const api = window.vitrine;
    await api.bootCabinet();
    const count = 513;
    const records = async () => {
      const { pages } = await api.readRawCabinet();
      const { quarantine } = await api.readImportArchive();
      return { pages: pages.length, held: quarantine.length };
    };
    const before = await records();
    if (stage === "seed") {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d");
      const rgba = ctx.createImageData(64, 64);
      crypto.getRandomValues(rgba.data);
      ctx.putImageData(rgba, 0, 0);
      const png = await new Promise((resolve) => canvas.toBlob(resolve));
      const bytes = await png.arrayBuffer();
      const sourceDigest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
        .map((n) => n.toString(16).padStart(2, "0"))
        .join("");
      const image = (order) => ({
        order,
        sourceDigest,
        title: "Plate " + order,
        width: 64,
        height: 64,
        mime: png.type,
        blob: new Blob([bytes], { type: png.type }),
        artist: "",
        shelfId: "unsorted",
        sourcePage: "",
        imageUrl: "",
        notes: "",
        tags: [],
        host: "",
      });
      await api.addPiecesBatch(Array.from({ length: count }, (_, i) => image(i)));
      await api.replaceImportArchive({
        jobs: [],
        quarantine: Array.from({ length: count }, (_, i) => ({
          id: "held-" + i,
          rowKey: String(i),
          reason: "review",
          input: image(i),
        })),
      });
    } else if (stage === "clear") {
      await api.clearAllPieces();
      await api.replaceImportArchive({ jobs: [], quarantine: [] });
    }
    return { before, after: await records() };
  }, stage);
  const empty = { pages: 0, held: 0 };
  const full = { pages: 513, held: 513 };
  assert.deepEqual(report.before, stage === "clear" ? full : empty);
  assert.deepEqual(report.after, stage === "seed" ? full : empty);
}
