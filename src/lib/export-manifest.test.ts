import assert from "node:assert/strict";
import test from "node:test";
import { buildSeriesManifest } from "./export-manifest.ts";

test("buildSeriesManifest sorts chapters numerically and totals counts", () => {
  const manifest = buildSeriesManifest({
    series: "Record Of Ragnarok",
    exportedAt: "2026-12-19T00:00:00.000Z",
    chapters: [
      {
        number: 10,
        folder: "Chapter-010",
        sourcePage: "https://example.test/ch-10",
        pageCount: 1,
        pages: [
          {
            index: 1,
            file: "Record-Of-Ragnarok/Chapter-010/001.jpg",
            title: "Page 1",
            width: 1440,
            height: 2048,
            mime: "image/jpeg",
            bytes: 12345,
            sha256: "abc",
            sourceUrl: "https://cdn.test/1.jpg",
          },
        ],
      },
      {
        number: 2,
        folder: "Chapter-002",
        sourcePage: "https://example.test/ch-2",
        pageCount: 2,
        pages: [
          {
            index: 1,
            file: "Record-Of-Ragnarok/Chapter-002/001.jpg",
            title: "Page 1",
            width: 1000,
            height: 1400,
            mime: "image/jpeg",
            bytes: 100,
            sha256: "def",
            sourceUrl: "https://cdn.test/a.jpg",
          },
          {
            index: 2,
            file: "Record-Of-Ragnarok/Chapter-002/002.jpg",
            title: "Page 2",
            width: 1000,
            height: 1400,
            mime: "image/jpeg",
            bytes: 200,
            sha256: "ghi",
            sourceUrl: "https://cdn.test/b.jpg",
          },
        ],
      },
    ],
  });

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.chapterCount, 2);
  assert.equal(manifest.pageCount, 3);
  assert.deepEqual(
    manifest.chapters.map((c) => c.number),
    [2, 10],
  );
  assert.equal(manifest.chapters[0]?.pages[0]?.sha256, "def");
});

test("publication addresses are opt-in and omit credentials, parameters and private schemes", async () => {
  const { publicationAddress } = await import("./export-manifest.ts");
  const page = "https://name:password@example.org:8443/chapter-1/?token=secret#private";
  assert.equal(publicationAddress(page), "");
  assert.equal(publicationAddress(page, true), "https://example.org:8443/chapter-1/");
  for (const source of ["file:///X:/secret.png", "archive://local/a/1", "data:image/png,abc", "/private", ""]) {
    assert.equal(publicationAddress(source, true), "");
  }
});
