// VITRINE_BROWSER=webkit node scripts/restore-browser.mjs --cycles=24
// Each launch reopens the same disposable profile. Keep an independent
// checksum list in localStorage so an empty database cannot pass on restart.
import assert from "node:assert/strict";

export async function checkStorage(tab, cycle, count) {
  const result = await tab.evaluate(
    async ({ cycle, count }) => {
      const api = window.vitrine;
      await api.bootCabinet();
      const digest = async (blob) => {
        const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
      };
      if (!cycle) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 512;
        const ctx = canvas.getContext("2d");
        const inputs = [];
        let state = 31;
        for (let order = 0; order < 24; order++) {
          const pixels = ctx.createImageData(512, 512);
          for (let i = 0; i < pixels.data.length; i++) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            pixels.data[i] = i % 4 === 3 ? 255 : state >>> 24;
          }
          ctx.putImageData(pixels, 0, 0);
          const blob = await new Promise((resolve) => canvas.toBlob(resolve));
          inputs.push({
            order,
            blob,
            sourceDigest: await digest(blob),
            mime: blob.type,
            shelfId: "unsorted",
            title: "Plate " + order,
            width: 512,
            height: 512,
            notes: "",
            artist: "",
            sourcePage: "",
            imageUrl: "",
            host: "",
            tags: [],
          });
        }
        const rows = await api.addPiecesBatch(inputs);
        localStorage.setItem(
          "checksums",
          JSON.stringify(rows.map((row) => [row.id, row.sourceDigest])),
        );
      }
      const expected = JSON.parse(localStorage.getItem("checksums"));
      if (expected?.length !== 24) throw Error("Missing image inventory");
      const { shelves, pages, issues } = await api.readRawCabinet();
      if (issues.length || pages.length !== 24) throw Error("Unexpected cabinet inventory");
      const ids = expected.map(([id]) => id);
      // The cabinet stores at most 12 tags. Continue with one individual
      // note edit per restart, checking the earlier bulk edits as well.
      const tagLimit = 12;
      function checkEdits(page, completed) {
        if (
          page.tags.length !== Math.min(completed, tagLimit) ||
          page.tags.some((tag, i) => tag !== "run-" + i)
        )
          throw Error("Lost tag at " + page.order);
        const note = page.order < completed - tagLimit ? "Updated plate " + page.order : "";
        if (page.notes !== note) throw Error("Lost note at " + page.order);
      }
      for (const page of pages) {
        const [id, hash] = expected[page.order];
        if (id !== page.id || hash !== page.sourceDigest || hash !== (await digest(page.blob)))
          throw Error("Original changed at " + page.order);
        checkEdits(page, cycle);
        const bitmap = await createImageBitmap(page.blob);
        if (bitmap.width !== 512 || bitmap.height !== 512) throw Error("Image dimensions changed");
        bitmap.close();
      }
      const copy = { shelves, pages, journal: await api.readImportArchive(), preferences: {} };
      // Alternate the direct API with the panel's abortable reader. Interrupt
      // after a different original at each restart, then retry the same copy.
      const controller = new AbortController();
      const reason = new Error("Stop export");
      const stopAt = 1 + (cycle % pages.length);
      const progress = [];
      try {
        await api.encodeBackup(copy, undefined, {
          signal: controller.signal,
          onProgress({ completed }) {
            progress.push(completed);
            if (completed === stopAt) controller.abort(reason);
          },
        });
        throw Error("Export completed after Stop");
      } catch (err) {
        if (err !== reason || progress.length !== stopAt + 1 || progress.at(-1) !== stopAt)
          throw err;
      }
      const options = cycle % 2 ? {} : { signal: new AbortController().signal };
      const full = await api.encodeBackup(copy, undefined, options);
      if (cycle < count) {
        if (cycle < tagLimit) await api.tagPieces(ids, "run-" + cycle);
        else {
          const order = cycle - tagLimit;
          await api.updatePiece(ids[order], { notes: "Updated plate " + order });
        }
      }
      const next = await api.readRawCabinet();
      const delta = await api.encodeBackup({ ...copy, pages: next.pages }, full, options);
      const read = await api.decodeBackup(delta, full, options);
      if (read.pages.length !== 24 || delta.size >= full.size)
        throw Error("Unexpected delta inventory");
      for (const page of read.pages) {
        const [id, hash] = expected[page.order];
        if (id !== page.id || hash !== (await digest(page.blob)))
          throw Error("Incorrect delta round trip at " + page.order);
        checkEdits(page, Math.min(cycle + 1, count));
      }
      return { stopped: stopAt, pages: pages.length, full: full.size, delta: delta.size };
    },
    { cycle, count },
  );
  assert.equal(result.pages, 24);
  console.log("PASS cycle", cycle, result);
}
