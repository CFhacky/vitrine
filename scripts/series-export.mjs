import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";

export async function checkSeriesExport(freshCabinet, snapshot) {
  const page = await freshCabinet();
  const releases = ["12.1", "12.10", "100", "101", "999", "1000"];
  const button = (name) => page.getByRole("button", { name, exact: true });
  const digests = await page.evaluate(async (releases) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 12;
    const context = canvas.getContext("2d");
    const rows = [];
    for (const [index, release] of releases.entries()) {
      context.fillStyle = "rgb(" + (20 + index * 35) + ", 41, 94)";
      context.fillRect(0, 0, 12, 12);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      const sourceDigest = Array.from(new Uint8Array(hash), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const sourcePage = "https://example.org/ink/chapter-" + release + "/";
      rows.push({
        id: "release-" + release,
        shelfId: "s",
        title: "Chapter " + release + " image 1",
        artist: "",
        notes: "",
        tags: [],
        sourcePage,
        sourceDigest,
        imageUrl: sourcePage + "original.png",
        host: "example.org",
        width: 12,
        height: 12,
        mime: blob.type,
        bytes: blob.size,
        blob,
        order: releases.length - index,
        savedAt: index + 1,
      });
    }
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const tx = db.transaction(["shelves", "pieces"], "readwrite");
      tx.objectStore("shelves").put({ id: "s", name: "Ink", createdAt: 1 });
      for (const row of rows) tx.objectStore("pieces").put(row);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    return rows.map((row) => row.sourceDigest);
  }, releases);
  await page.reload();
  await page.locator(".vt-volume").click();
  await button("Save series").click();
  await button("Pack CBZ").click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Save CBZ" }).click(),
  ]);
  const buffer = await readFile(await download.path());
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const pages = Object.keys(zip.files).filter((name) => name.endsWith(".png"));
  const expected = releases.map(
    (release) => "Ink/Chapter-" + release.replace(/^\d+/, (n) => n.padStart(4, "0")) + "/001.png",
  );
  const info = await Promise.all(
    pages.map((name) => zip.file(name.replace("001.png", "ComicInfo.xml")).async("string")),
  );
  const numbers = await page.evaluate(
    (xml) =>
      xml.map((text) => {
        const document = new DOMParser().parseFromString(text, "application/xml");
        if (document.querySelector("parsererror")) throw Error("Invalid ComicInfo");
        return document.querySelector("Number")?.textContent;
      }),
    info,
  );
  assert.deepEqual(numbers, releases);
  assert.deepEqual(pages, expected);
  assert.deepEqual([...pages].sort(), expected);
  const manifest = JSON.parse(await zip.file("Ink/manifest.json").async("string"));
  assert.deepEqual(
    manifest.chapters.map((ch) => ch.pages[0].file),
    expected,
  );
  assert.deepEqual(
    manifest.chapters.map((ch) => ch.pages[0].sha256),
    digests,
  );
  await page.context().close();
  const imported = await freshCabinet();
  await imported.locator('input[accept*=".cbz"]').setInputFiles({
    name: "Ink.cbz",
    mimeType: "application/vnd.comicbook+zip",
    buffer,
  });
  await imported.locator(".vt-volume").click();
  const rows = (await snapshot(imported)).pages.sort((a, b) => a.order - b.order);
  assert.deepEqual(
    rows.map((row) => row.title),
    releases.map((release) => "Chapter " + release + " Page 1"),
  );
  assert.deepEqual(
    rows.map((row) => Buffer.from(row.digest).toString("hex")),
    digests,
  );
  assert.equal(await imported.locator(".vt-chapter").count(), releases.length);
  await imported.context().close();
  console.log(
    "PASS Save series CBZ preserved 12.1 and 12.10 and sorted 100, 101, 999 and 1000 by path, manifest and ComicInfo.",
  );
}
