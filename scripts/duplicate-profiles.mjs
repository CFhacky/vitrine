// VITRINE_BROWSER=webkit node --experimental-strip-types scripts/restore-browser.mjs --duplicate-profiles
// Disposable profiles only. Measure explicit copies, not process memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeBackup } from "../src/lib/backup.ts";
import { illustratedPng } from "./fixture-png.mjs";

const count = 64;
const original = illustratedPng(73);
const changed = illustratedPng(404);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mime = (n) => (n % 2 ? "image/png" : "");
const replaced = (n) => n === 0 || n === count - 1;

async function seed(file) {
  const pages = Array.from({ length: count }, (_, order) => ({
    id: "p" + order,
    title: "Page " + order,
    shelfId: "unsorted",
    mime: "image/png",
    artist: "",
    notes: "",
    tags: [],
    imageUrl: "",
    host: "",
    sourcePage: "",
    savedAt: 1,
    width: 1024,
    height: 1024,
    order,
    bytes: original.length,
    sourceDigest: hash(original),
    blob: new Blob([original], { type: mime(order) }),
  }));
  const archive = await encodeBackup({
    pages,
    shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 1 }],
    preferences: { "vitrine-theme": "archive" },
    journal: { jobs: [], quarantine: [] },
  });
  await writeFile(file, archive.stream());
}

async function download(page, path, update) {
  const waiting = page.waitForEvent("download");
  const measured = await page.evaluate(async (update) => {
    const api = window.vitrine;
    const { shelves, pages } = await api.readRawCabinet();
    pages.sort((a, b) => a.order - b.order);
    const wrappers = new Set(pages.map((p) => p.blob)).size;
    const [base, replacement] = document.querySelector("input").files;
    if (update) {
      const bytes = await replacement.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      for (const p of [pages[0], pages.at(-1)]) {
        p.blob = new Blob([bytes], { type: p.blob.type });
        p.bytes = p.blob.size;
        p.sourceDigest = Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
      }
    }
    const copy = {
      pages,
      shelves,
      journal: { jobs: [], quarantine: [] },
      preferences: { "vitrine-theme": update ? "midnight" : "archive" },
    };
    const NativeBlob = window.Blob;
    let detached = 0;
    window.Blob = new Proxy(NativeBlob, {
      construct(ctor, args, target) {
        for (const part of args[0] ?? [])
          if (part instanceof ArrayBuffer) detached += part.byteLength;
        return Reflect.construct(ctor, args, target);
      },
    });
    try {
      const file = await api.encodeBackup(copy, update ? base : undefined);
      const a = document.createElement("a");
      a.download = update ? "edits.vitrine-delta" : "full.vitrine";
      a.href = URL.createObjectURL(file);
      document.body.append(a);
      a.click();
      return { wrappers, detached, size: file.size };
    } finally {
      window.Blob = NativeBlob;
    }
  }, update);
  const download = await waiting;
  await download.saveAs(path);
  assert.equal(measured.wrappers, count);
  if (process.env.VITRINE_BROWSER === "webkit")
    assert.equal(measured.detached, update ? changed.length : original.length);
  // Inspect raw bytes independently of the Vitrine decoder.
  const bytes = await readFile(path);
  assert.equal(bytes.length, measured.size);
  let offset = 68 + bytes.readUInt32BE(0);
  const index = bytes.subarray(68, offset);
  assert.equal(hash(index), bytes.toString("ascii", 4, 68));
  const { images } = JSON.parse(index);
  assert.equal(images.length, count);
  for (const [i, part] of images.entries()) {
    const expected = update && replaced(i) ? changed : original;
    assert.equal(part.hash, hash(expected));
    assert.equal(part.type, mime(i));
    assert.equal(part.size, expected.length);
    assert.equal(!!part.fromBase, update && !replaced(i));
    if (!part.fromBase) {
      assert.ok(bytes.subarray(offset, offset + part.size).equals(expected));
      offset += part.size;
    }
  }
  assert.equal(offset, bytes.length);
  console.log("PASS", update ? "incremental" : "full", "download", measured);
}

export async function duplicateProfiles(page, root, mode, reopen) {
  const full = join(root, "full.vitrine");
  const delta = join(root, "update.vitrine-delta");
  const profile = join(root, mode + "-input.vitrine");
  if (mode === "seed") await seed(profile);
  else await copyFile(full, profile);
  const files = mode === "delta" ? [profile, delta] : [profile];
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    document.body.append(input);
  });
  await page.locator("input").setInputFiles(files);
  await page.evaluate(async () => {
    await window.vitrine.bootCabinet();
    const [base, edit] = document.querySelector("input").files;
    window.verified = await window.vitrine.decodeBackup(edit || base, edit && base);
  });
  for (const file of files) await rm(file);
  await page.evaluate(() => window.vitrine.restoreCabinetCopy(window.verified, ["vitrine-theme"]));
  const check = await reopen();
  const result = await check.evaluate(async () => {
    const api = window.vitrine;
    const state = await api.recoverInterruptedRestore();
    await api.bootCabinet();
    const { pages, issues } = await api.readRawCabinet();
    const rows = [];
    for (const p of pages.sort((a, b) => a.order - b.order)) {
      const digest = await crypto.subtle.digest("SHA-256", await p.blob.arrayBuffer());
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
        "",
      );
      if (hex !== p.sourceDigest) throw Error("Restored digest changed");
      rows.push([p.id, p.order, p.blob.type, hex]);
    }
    return { state, rows, issues: issues.length, theme: localStorage.getItem("vitrine-theme") };
  });
  assert.deepEqual(result, {
    state: "none",
    issues: 0,
    theme: mode === "delta" ? "midnight" : "archive",
    rows: Array.from({ length: count }, (_, i) => [
      "p" + i,
      i,
      mime(i),
      hash(mode === "delta" && replaced(i) ? changed : original),
    ]),
  });
  console.log("PASS", mode, "cold restart", result.rows.length, "images");
  if (mode !== "seed") return;
  const alternate = join(root, "replacement.png");
  await writeFile(alternate, changed);
  await check.evaluate(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    document.body.append(input);
  });
  await download(check, full, false);
  await check.locator("input").setInputFiles([full, alternate]);
  await download(check, delta, true);
}
