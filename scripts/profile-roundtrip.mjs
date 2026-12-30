// Run with a trusted older source checkout containing scripts/restore-fixture.ts
// and its installed dependencies. All profiles are created by this script.
// Add --older-undo to gate use of the older writer on an upgraded copy.
// An older release may restore pixels yet discard their matching index.
import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { build } from "vite";

const current = fileURLToPath(new URL("../", import.meta.url));
assert(process.argv[2], "Supply a trusted earlier Vitrine checkout, never a browser profile");
async function bundle(root) {
  const [{ output }] = await build({
    root,
    configFile: false,
    logLevel: "error",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: { alias: { "@": join(root, "src") } },
    build: {
      write: false,
      lib: {
        entry: join(root, "scripts", "restore-fixture.ts"),
        name: "vitrine",
        formats: ["iife"],
      },
      rollupOptions: { output: { exports: "named" } },
    },
  });
  return output.find((item) => item.type === "chunk").code;
}
const older = await bundle(resolve(process.argv[2]));
const newer = await bundle(current);
assert(older !== newer, "The two storage builds must differ");
const channel = process.env.VITRINE_BROWSER || "chrome";
const engine = channel === "webkit" ? webkit : channel === "firefox" ? firefox : chromium;
const origin = "https://vitrine.test/";
const scratch = await mkdtemp(join(tmpdir(), "vitrine-version-"));

async function run(name, code, step) {
  const context = await engine.launchPersistentContext(join(scratch, name), {
    channel: engine === chromium ? channel : undefined,
    serviceWorkers: "block",
  });
  try {
    const errors = [];
    await context.route(/^https?:/, (route) =>
      route.request().url() === origin
        ? route.fulfill({ body: "<!doctype html>", contentType: "text/html" })
        : route.abort(),
    );
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.name));
    await page.goto(origin);
    await page.addScriptTag({ content: code });
    const result = await page.evaluate(async (step) => {
      const api = window.vitrine;
      await api.recoverInterruptedRestore();
      await api.bootCabinet();
      const current = () => api.getCabinetSnapshot().pieces[0];
      const digest = async (blob) => Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
      const make = async (color) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 64, 64);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve));
        return new File([blob], "scan.png", { type: "image/png" });
      };
      const text = (digest, word) => ({
        digest, source: "ocr", boxes: [{ text: word, x: 0, y: 0, w: 1, h: 1 }],
      });
      if (step === "seed") {
        const blob = await make("red");
        const sourceDigest = await digest(blob);
        await api.addPiece({
          title: "Test", shelfId: "unsorted", artist: "", notes: "", tags: [],
          host: "", sourcePage: "", imageUrl: "", order: 0, width: 64, height: 64,
          blob, sourceDigest, mime: blob.type, pageText: text(sourceDigest, "Original"),
        });
        await api.replaceDamagedImage(current(), sourceDigest, await make("green"));
      }
      if (step === "index")
        await api.savePageText(current(), text(current().sourceDigest, "Replacement"));
      if (step === "note") await api.updatePiece(current().id, { notes: "Earlier version" });
      if (step === "undo") await api.undoImageReplacement(current());
      const { pages, issues } = await api.readRawCabinet();
      if (pages.length !== 1 || issues.length) throw Error("Invalid migrated cabinet");
      const [row] = pages;
      return {
        id: row.id, notes: row.notes, hash: await digest(row.blob), digest: row.sourceDigest,
        text: row.pageText, prior: row.imageHistory?.[0]?.pageText,
        original: row.imageHistory && await digest(row.imageHistory[0].blob),
      };
    }, step);
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await context.close();
  }
}

try {
  const seed = await run("original", older, "seed");
  assert.equal(seed.original, seed.text.digest);
  assert.notEqual(seed.hash, seed.original);
  await cp(join(scratch, "original"), join(scratch, "upgrade"), { recursive: true });
  const indexed = await run("upgrade", newer, "index");
  assert.equal(indexed.id, seed.id);
  assert.equal(indexed.hash, seed.hash);
  assert.equal(indexed.digest, indexed.hash);
  assert.equal(indexed.text.digest, indexed.hash);
  assert.deepEqual(indexed.prior, seed.text);
  await cp(join(scratch, "upgrade"), join(scratch, "rollback"), { recursive: true });
  const edited = await run("rollback", older, "note");
  assert.deepEqual(edited, { ...indexed, notes: "Earlier version" });
  const undone = await run("rollback", newer, "undo");
  assert.equal(undone.hash, seed.original);
  assert.equal(undone.digest, seed.original);
  assert.deepEqual(undone.text, seed.text);
  assert.equal(undone.notes, edited.notes);
  assert.deepEqual(await run("upgrade", newer, "read"), indexed);
  assert.deepEqual(await run("original", older, "read"), seed);
  console.log("PASS", channel, "six launches, copied profile, earlier writer, restored text and two unchanged controls");
  if (process.argv.includes("--older-undo")) {
    await cp(join(scratch, "original"), join(scratch, "pre-upgrade"), { recursive: true });
    const restored = await run("pre-upgrade", older, "undo");
    assert.equal(restored.id, seed.id);
    assert.equal(restored.hash, seed.original);
    assert.equal(restored.digest, restored.hash);
    assert.deepEqual(restored.text, seed.text);
    assert.deepEqual(await run("original", older, "read"), seed);
    console.log("PASS", channel, "older Undo on a copy of the untouched pre-upgrade profile");
    await cp(join(scratch, "upgrade"), join(scratch, "older-undo"), { recursive: true });
    const legacy = await run("older-undo", older, "undo");
    const reopened = await run("older-undo", newer, "read");
    assert.deepEqual(reopened, legacy);
    assert.deepEqual(await run("upgrade", newer, "read"), indexed);
    assert.equal(legacy.id, seed.id);
    assert.equal(legacy.hash, seed.original, "The earlier writer could not restore the original image.");
    assert.equal(legacy.digest, legacy.hash);
    assert.deepEqual(legacy.text, seed.text,
      "Older Undo lost the original text. Roll back with an untouched pre-upgrade profile.");
    console.log("PASS", channel, "older Undo restored image and text and preserved the upgrade control");
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
