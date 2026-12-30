// Synthetic v1 archive produced by the collector preview at 88e9b3d. Rebuild
// its exact bytes independently so the current writer cannot hide a regression.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const key = "s\nexample.org|/comic/ash|12.10";
const preferences = {
  "vitrine-progress": JSON.stringify({
    seen: ["p"],
    page: { [key]: "p" },
    history: ["p"],
    fit: "width",
    rtl: false,
    bookmarks: ["p"],
    exported: [key],
  }),
  "vitrine-covers": '{"s":"p"}',
  "vitrine-theme": "midnight",
  "vitrine-blocked-hashes": '["abcdef1234567890"]',
  "vitrine-reader:unsorted": null,
  "vitrine-reader:s": '{"mode":"spread","rtl":false}',
};
function archive() {
  const json = JSON.stringify({
    pages: [
      {
        id: "p",
        shelfId: "s",
        title: "Page 1",
        artist: "",
        notes: "",
        tags: [],
        sourcePage: "https://example.org/comic/ash-chapter-12.10/",
        imageUrl: "https://example.org/page.png",
        host: "example.org",
        savedAt: 3,
        width: 1,
        height: 1,
        mime: "image/png",
        bytes: 68,
        order: 1,
        blob: { imagePart: 0 },
      },
    ],
    shelves: [
      { id: "unsorted", name: "Unsorted", createdAt: 0 },
      { id: "s", name: "Ash", createdAt: 1 },
    ],
    journal: { jobs: [], quarantine: [] },
    preferences,
  });
  const manifest = Buffer.from(
    JSON.stringify({
      format: "vitrine-1",
      images: [{ size: 68, type: "image/png", hash: hash(png) }],
      json,
    }),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32BE(manifest.length);
  const file = Buffer.concat([size, Buffer.from(hash(manifest)), manifest, png]);
  assert.equal(hash(file), "1c557f3c28a661aae1a35ea631a599609e1a3cc08cf07cff4c40dff6fafb50b8");
  return file;
}

export async function restoreLegacy(open) {
  const owner = await open();
  // This archive predates notebooks. An empty cabinet can still have
  // notes referring to removed pages, plus settings from a previous import.
  const note = {
    id: "removed-page",
    series: "Earlier edition",
    chapter: "12.10",
    page: 3,
    text: "Keep this observation.",
    tags: ["archive"],
    changed: "2026-12-30T00:00:00Z",
  };
  await owner.evaluate(
    async ({ bytes, note }) => {
      localStorage.setItem("vitrine-notebook-v1", JSON.stringify([note]));
      localStorage.setItem("vitrine-reader:unsorted", '{"mode":"scroll"}');
      localStorage.setItem("vitrine-theme", "mono");
      localStorage.setItem("vitrine-progress", '{"seen":["removed-page"]}');
      const api = window.vitrine;
      window.copy = await api.decodeBackup(new Blob([new Uint8Array(bytes)]));
      api.validateBackupPreferences(window.copy.preferences);
    },
    { bytes: Array.from(archive()), note },
  );
  const peer = await open();
  const edited = {
    ...note,
    text: "Edited after preflight.\nStill here.",
    changed: "2026-12-30T01:00:00Z",
  };
  const notebook = JSON.stringify([edited], null, 2);
  await peer.evaluate((raw) => localStorage.setItem("vitrine-notebook-v1", raw), notebook);
  await peer.close();
  await owner.evaluate(async () => {
    await window.vitrine.restoreCabinetCopy(window.copy, [
      ...Object.keys(window.copy.preferences),
      "vitrine-waiting-v1",
      "vitrine-studio-v1",
      "vitrine-notebook-v1",
      "vitrine-series-meta-v1",
    ]);
  });
  await owner.close();
  const tab = await open();
  const actual = await tab.evaluate(async () => {
    const api = window.vitrine;
    const { pages, shelves, issues } = await api.readRawCabinet();
    const progress = api.readProgress();
    const library = api.buildLibrary(pages, shelves, new Set(progress.seen), "unsorted");
    const chapter = library[0].chapters[0];
    const image = await createImageBitmap(pages[0].blob);
    image.close();
    return {
      issues,
      id: pages[0].id,
      key: chapter.key,
      resume: progress.page[chapter.key],
      bytes: Array.from(new Uint8Array(await pages[0].blob.arrayBuffer())),
      hasSourceDigest: pages[0].sourceDigest !== undefined,
      notes: api.readNotes(localStorage),
      preferences: Object.fromEntries(Object.entries(localStorage)),
    };
  });
  assert.deepEqual(actual, {
    issues: [],
    id: "p",
    key,
    resume: "p",
    bytes: Array.from(png),
    hasSourceDigest: false,
    notes: [edited],
    preferences: {
      ...Object.fromEntries(Object.entries(preferences).filter(([, value]) => value !== null)),
      "vitrine-notebook-v1": notebook,
    },
  });
  console.log(
    "PASS omitted notebook retained a concurrent edit, explicit null reset reader settings and present preferences replaced stale values.",
  );
  console.log(
    "PASS 88e9b3d archive, original PNG, decimal chapter resume, bookmarks, covers and legacy preferences.",
  );
}
