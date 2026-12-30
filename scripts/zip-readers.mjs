// node --experimental-strip-types scripts/zip-readers.mjs
// Optional local interoperability check. Needs Info-ZIP unzip with a UTF-8
// locale and Python 3 with PyMuPDF. All files are synthetic and disposable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipStored } from "../src/lib/export-set.ts";
import { buildSeriesManifest } from "../src/lib/export-manifest.ts";
import {
  archivePath,
  chapterFolder,
  comicInfo,
  pageFile,
  safeSegment,
} from "../src/lib/library.ts";
import { streamZip64 } from "../src/lib/stream-archive.ts";
import { fixturePng } from "./fixture-png.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const series = "Cafe\u0301 & 墨 𠮷";
const entries = [];
const chapters = [];
// Deliberate reverse chapter order, with each image carrying its ordinal
// in the top-left pixel so a reader reordering pages cannot pass.
for (const number of [10, 2]) {
  const folder = "000" + (chapters.length + 1) + "-" + chapterFolder(number, "");
  const pages = [];
  for (let i = 0; i < 3; i++) {
    const image = fixturePng(3 * chapters.length + i + 1);
    const mime = "image/png";
    const file = archivePath(series, folder, pageFile(i, mime));
    entries.push({ name: file, blob: new Blob([image], { type: mime }) });
    pages.push({
      file,
      title: "Page " + (i + 1),
      index: i + 1,
      width: 1024,
      height: 1024,
      bytes: image.length,
      mime,
      sha256: sha(image),
      sourceUrl: "",
    });
  }
  const xml = comicInfo({
    series,
    number,
    title: folder,
    pageCount: 3,
    web: "",
    pageWidth: 1024,
    pageHeight: 1024,
  });
  entries.push({ name: archivePath(series, folder, "ComicInfo.xml"), blob: new Blob([xml]) });
  chapters.push({ number, folder: safeSegment(folder), pages, pageCount: 3, sourcePage: "" });
}
const manifest = buildSeriesManifest({ series, chapters, preserveOrder: true });
entries.push({
  name: safeSegment(series) + "/manifest.json",
  blob: new Blob([JSON.stringify(manifest)]),
});
const expected = await Promise.all(
  entries.map(async ({ name, blob }) => [name, sha(Buffer.from(await blob.arrayBuffer()))]),
);
const plan = {
  length: entries.length,
  async *produce() {
    yield* entries;
  },
};
const root = await mkdtemp(join(tmpdir(), "vitrine-readers-"));
try {
  for (const mode of ["zip64", "zip64-repeat", "classic"]) {
    const path = join(root, mode + ".zip");
    const parts = [];
    if (mode === "classic") parts.push(await zipStored(plan));
    else
      await streamZip64(
        plan,
        async () =>
          new WritableStream({
            write(chunk) {
              parts.push(chunk.slice());
            },
          }),
        new AbortController().signal,
      );
    const data = Buffer.from(await new Blob(parts).arrayBuffer());
    await writeFile(path, data);
    const unpacked = join(root, mode);
    const names = execFileSync("unzip", ["-Z1", path], { encoding: "utf8" })
      .trimEnd()
      .split(/\r?\n/);
    assert.deepEqual(
      names,
      entries.map((e) => e.name),
    );
    execFileSync("unzip", ["-q", path, "-d", unpacked]);
    for (const [name, digest] of expected)
      assert.equal(sha(await readFile(join(unpacked, name))), digest);
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-c",
        `
import hashlib, json, sys, zipfile, pymupdf
with zipfile.ZipFile(sys.argv[1]) as archive:
    members = archive.infolist()
    actual = [[row.filename, hashlib.sha256(archive.read(row)).hexdigest()] for row in members]
    if actual != json.loads(sys.argv[2]):
        raise ValueError("Mismatched archive entries")
    if any(row.extract_version == 45 for row in members) != (sys.argv[3] != "classic"):
        raise ValueError("Unexpected archive mode")
with pymupdf.open(stream=open(sys.argv[1], "rb").read(), filetype="cbz") as book:
    if book.page_count != 6:
        raise ValueError("Unexpected CBZ page count")
    for index, page in enumerate(book):
        pixmap = page.get_pixmap(matrix=pymupdf.Matrix(96/72,96/72),colorspace=pymupdf.csGRAY)
        if (pixmap.width,pixmap.height,pixmap.pixel(0,0)[0]) != (1024,1024,index+1):
            raise ValueError(("Unexpected CBZ image",index,pixmap.width,pixmap.height,pixmap.pixel(0,0)))
`,
        path,
        JSON.stringify(expected),
        mode,
      ],
      { stdio: "inherit" },
    );
    console.log(
      "PASS",
      mode,
      data.length,
      "bytes, 9 names and SHA-256 hashes via Info-ZIP and Python zipfile, six ordered PyMuPDF pages.",
    );
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
