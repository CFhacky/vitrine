import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import JSZip from "jszip";

export async function checkSeriesExport(freshCabinet, snapshot) {
  const releases = ["12.1", "12.10", "100", "101", "999", "1000"];
  await checkReleases(freshCabinet, snapshot, releases, false);
  await checkReleases(freshCabinet, snapshot, ["12", "12A", "12B", ...releases], true, true);
  // The natural importer treats .2 and .10 as 2 and 10. The library
  // orders by numeric chapter first, so 12.10 appears before 12.2.
  await checkReleases(freshCabinet, snapshot, ["12.1", "12.10", "12.2", "13", "1000"], true);
  await checkReleases(freshCabinet, snapshot, ["12", "12.1", "12.1"], true);
  console.log(
    "PASS Save series CBZ preserved whole, lettered and decimal releases through 1000 by path, manifest, ComicInfo and reimport.",
  );
}

async function checkReleases(freshCabinet, snapshot, releases, prefixed, checkFolder = false) {
  const page = await freshCabinet();
  const button = (name) => page.getByRole("button", { name, exact: true });
  const digests = await page.evaluate(async (releases) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 12;
    const context = canvas.getContext("2d");
    const rows = [];
    for (const [index, release] of releases.entries()) {
      context.fillStyle = "rgb(" + (20 + index * 24) + ", 41, 94)";
      context.fillRect(0, 0, 12, 12);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      const sourceDigest = Array.from(new Uint8Array(hash), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const series = releases.indexOf(release) === index ? "ink" : "alternate";
      // A stale source address on chapter 13 must not merge it into 12.10.
      const address = release === "13" ? "12.10" : release;
      const sourcePage = "https://example.org/" + series + "/chapter-" + address + "/";
      rows.push({
        id: "release-" + index,
        shelfId: "s",
        title: "Chapter " + release + " image 1",
        artist: "",
        notes: "",
        tags: [],
        sourcePage,
        sourceDigest,
        imageUrl: sourcePage + release + ".png",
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
      tx.objectStore("shelves").put({ id: "s", name: "Ink & 夜", createdAt: 1 });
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
  if (new Set(releases).size !== releases.length) {
    // Ordinals should never disguise a collision between distinct sources.
    await page.waitForFunction(() => window.exportMessages().includes("Duplicate output paths. Save these chapters individually."));
    assert.equal(await button("Pack CBZ").count(), 0);
    await page.context().close();
    console.log("PASS duplicate chapter paths refused even with mixed releases requiring an ordinal prefix.");
    return;
  }
  await button("Pack CBZ").click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Save CBZ" }).click(),
  ]);
  const buffer = await readFile(await download.path());
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const pages = Object.keys(zip.files).filter((name) => name.endsWith(".png"));
  const expected = releases.map(
    (release, index) => "Ink-夜/" + (prefixed ? String(index + 1).padStart(4, "0") + "_" : "") +
      "Chapter-" + release.replace(/^\d+/, (n) => n.padStart(4, "0")) + "/001.png",
  );
  const info = await Promise.all(
    pages.map((name) => zip.file(name.replace("001.png", "ComicInfo.xml")).async("string")),
  );
  const metadata = await page.evaluate(
    (xml) =>
      xml.map((text) => {
        const document = new DOMParser().parseFromString(text, "application/xml");
        if (document.querySelector("parsererror")) throw Error("Invalid ComicInfo");
        return ["Series", "Number", "Title", "PageCount"].map(tag => document.querySelector(tag)?.textContent);
      }),
    info,
  );
  assert.deepEqual(metadata, releases.map((release, i) => [
    "Ink & 夜", release, expected[i].split("/")[1].replace(/^\d+_/, "").replace("Chapter-", "Chapter "), "1",
  ]));
  assert.deepEqual(pages, expected);
  assert.deepEqual([...pages].sort(), expected);
  const manifest = JSON.parse(await zip.file("Ink-夜/manifest.json").async("string"));
  assert.equal(manifest.series, "Ink & 夜");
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
  await checkImported(imported, snapshot, releases, digests, checkFolder ? zip.file(expected[0]) : undefined);
  if (!checkFolder) return;
  const root = await mkdtemp(join(tmpdir(), "vitrine-series-"));
  try {
    // Only materialize expected synthetic files, independent of ZIP order.
    for (const name of [...expected].reverse()) {
      const target = join(root, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, await zip.file(name).async("nodebuffer"));
      await writeFile(join(dirname(target), "ComicInfo.xml"), await zip.file(name.replace("001.png", "ComicInfo.xml")).async("nodebuffer"));
    }
    const folder = await freshCabinet();
    const control = (name) => folder.getByRole("button", { name, exact: true });
    if (!(await control("Folder").isVisible())) await control("Add titles").click();
    const [picker] = await Promise.all([folder.waitForEvent("filechooser"), control("Folder").click()]);
    await picker.setFiles(root);
    assert.equal(await folder.getByLabel("Series name").inputValue(), "Ink & 夜");
    assert.deepEqual(
      await folder.locator('input[aria-label^="Chapter label"]').evaluateAll(inputs => inputs.map(input => input.value)),
      releases.map(release => "Chapter " + release),
    );
    await control("Import selected").click();
    await control("Done").click();
    await folder.reload();
    await checkImported(folder, snapshot, releases, digests);
    console.log("PASS mixed releases through default folder preview, import and reload.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function checkImported(imported, snapshot, releases, digests, sample) {
  await imported.locator(".vt-volume").filter({ hasText: "Ink & 夜" }).click();
  const rows = (await snapshot(imported)).pages.sort((a, b) => a.order - b.order);
  assert.deepEqual(
    rows.map((row) => row.title),
    releases.map((release) => "Chapter " + release + " Page 1"),
  );
  assert.deepEqual(
    rows.map((row) => Buffer.from(row.digest).toString("hex")),
    digests,
  );
  const labels = () => imported.locator(".vt-chapter button[aria-pressed]")
    .evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")));
  assert.deepEqual(await labels(), releases.map(release => "Select Chapter " + release));
  if (sample) {
    // Adding an ordinary chapter later must not move earlier mixed releases
    // into a separate, explicitly positioned Studio volume.
    const extra = new JSZip();
    extra.file("Chapter-0200/001.png", await sample.async("nodebuffer"));
    extra.file("Chapter-0200/ComicInfo.xml", "<ComicInfo><Series>Ink &amp; 夜</Series><Number>200</Number></ComicInfo>");
    await imported.locator('input[accept*=".cbz"]').setInputFiles({
      name: "extra.cbz",
      mimeType: "application/vnd.comicbook+zip",
      buffer: await extra.generateAsync({ type: "nodebuffer" }),
    });
    await imported.getByRole("button", { name: "Select Chapter 200", exact: true }).waitFor();
    assert.deepEqual(
      await labels(),
      releases.flatMap(release => release === "101" ? ["Select Chapter 101", "Select Chapter 200"] : ["Select Chapter " + release]),
    );
    console.log("PASS later chapter filed at numeric position among mixed releases.");
  }
  await imported.context().close();
}
