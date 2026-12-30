// VITRINE_BROWSER=webkit node scripts/stitch-persistence.mjs
// Check file-backed images from previous sessions, never a real profile.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { build } from "vite";

const src = fileURLToPath(new URL("../src", import.meta.url));
const [{ output }] = await build({
  configFile: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  logLevel: "error",
  resolve: { alias: { "@": src } },
  build: {
    write: false,
    lib: { entry: join(src, "lib/cabinet-store.ts"), name: "cabinet", formats: ["iife"] },
    rollupOptions: { output: { exports: "named" } },
  },
});
const channel = process.env.VITRINE_BROWSER || "chrome";
const engine = channel === "webkit" ? webkit : channel === "firefox" ? firefox : chromium;
const origin = "https://vitrine.test/";
const profile = await mkdtemp(join(tmpdir(), "vitrine-stitch-"));
async function run(action) {
  const context = await engine.launchPersistentContext(profile, {
    channel: engine === chromium ? channel : undefined,
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", (route) =>
      route.request().url() === origin
        ? route.fulfill({ body: "<!doctype html>", contentType: "text/html" })
        : route.abort(),
    );
    const page = await context.newPage();
    await page.goto(origin);
    await page.addScriptTag({ content: output.find((item) => item.type === "chunk").code });
    await page.evaluate(async () => {
      await window.cabinet.bootCabinet();
      window.digest = async (data) =>
        Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", await data.arrayBuffer())),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
      window.hashes = async (pages) => {
        const hashes = {};
        async function visit(p) {
          hashes[p.title] = await window.digest(p.blob);
          hashes["history-" + p.title] = await window.digest(p.imageHistory[0].blob);
          hashes["pdf-" + p.title] = await window.digest(p.pdfSource.blob);
          for (const child of p.originals ?? []) await visit(child);
        }
        for (const p of pages) await visit(p);
        return hashes;
      };
      window.makePage = async (title) => {
        const blob = new Blob([title], { type: "image/png" });
        const pdf = new Blob(["pdf-" + title], { type: "application/pdf" });
        const history = new Blob(["history-" + title], { type: "image/png" });
        const fields = { width: 1, height: 1, mime: blob.type };
        return {
          ...fields,
          title,
          blob,
          sourceDigest: await window.digest(blob),
          imageUrl: title,
          sourcePage: title,
          shelfId: "unsorted",
          artist: "",
          host: "",
          tags: [],
          notes: "",
          pdfSource: { blob: pdf, digest: await window.digest(pdf), name: title + ".pdf" },
          imageRevision: title,
          imageHistory: [
            {
              ...fields,
              blob: history,
              sourceDigest: await window.digest(history),
              revision: title,
              bytes: history.size,
            },
          ],
        };
      };
    });
    return await page.evaluate(action);
  } finally {
    await context.close();
  }
}
try {
  await run(async () => {
    const db = window.cabinet;
    const stitched = await window.makePage("spread");
    stitched.originals = await Promise.all(
      ["left", "right"].map(async (title, index) => {
        const piece = await window.makePage(title);
        return { ...piece, id: title, savedAt: 1, order: index, bytes: piece.blob.size };
      }),
    );
    await db.addPiecesBatch([
      await window.makePage("top"),
      await window.makePage("bottom"),
      stitched,
      await window.makePage("deleted"),
    ]);
  });
  const live = await run(async () => {
    const db = window.cabinet;
    const { pieces } = db.getCabinetSnapshot();
    const original = (title) => pieces.find((piece) => piece.title === title);
    const joined = await window.makePage("joined");
    joined.originals = [];
    for (const title of ["top", "bottom"]) {
      const originalPage = original(title);
      const { piece, blob } = await db.captureOriginal(originalPage, db.pieceBlob(originalPage.id));
      joined.originals.push({ ...piece, blob });
    }
    await db.addPiecesBatch(
      [joined],
      joined.originals.map((p) => p.id),
    );
    const spread = original("spread");
    const split = [];
    for (const { blob, ...piece } of spread.originals)
      split.push(await db.captureOriginal(piece, blob));
    await db.restorePieces(split, [spread.id]);
    const piece = original("deleted");
    const undo = await db.captureOriginal(piece, db.pieceBlob(piece.id));
    await db.removePiece(piece.id);
    await db.restorePieces([undo]);
    const active = db.getCabinetSnapshot().pieces;
    return window.hashes(active.map((p) => ({ ...p, blob: db.pieceBlob(p.id) })));
  });
  const cold = await run(async () => {
    const { pages } = await window.cabinet.readRawCabinet();
    return window.hashes(pages);
  });
  const expected = {};
  for (const title of ["top", "bottom", "left", "right", "joined", "deleted"]) {
    for (const key of [title, "history-" + title, "pdf-" + title])
      expected[key] = createHash("sha256").update(key).digest("hex");
  }
  assert.deepEqual(live, expected);
  assert.deepEqual(cold, expected);
  console.log(
    "PASS",
    channel,
    "stitch, split and delete/undo retain 18 image, history and PDF hashes across three launches.",
  );
} finally {
  await rm(profile, { recursive: true, force: true });
}
