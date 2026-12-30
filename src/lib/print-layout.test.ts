import { strict as assert } from "node:assert";
import test from "node:test";
import { PDFDocument, PDFArray, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { chapterPdf } from "./chapter-pdf.ts";
import { printPlacement, type PrintPreset } from "./print-layout.ts";
import { validateBackupPreferences } from "./backup-preferences.ts";

const a4 = { paper: "A4", orientation: "auto", marginMm: 10 } as const;

test("automatic paper orientation fits wide spreads and vertical strips without clipping", () => {
  for (const [width, height] of [
    [2400, 1600],
    [900, 12000],
    [2000, 2000],
  ]) {
    const { sheetWidth, sheetHeight, draw, ppi } = printPlacement(width, height, a4);
    assert.equal(sheetWidth > sheetHeight, width > height);
    assert.equal(draw.x * 2 + draw.width, sheetWidth);
    assert.equal(draw.y * 2 + draw.height, sheetHeight);
    assert.ok(Math.abs(draw.width / draw.height - width / height) < 1e-9);
    assert.ok(Math.abs(Math.min(draw.x, draw.y) - (10 * 72) / 25.4) < 1e-9);
    assert.ok(Math.abs(ppi - (width * 72) / draw.width) < 1e-9);
  }
});

test("A4 PDF readback includes the fitted artwork and minimum physical margin", async () => {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const blob = await chapterPdf([{ bytes, mime: "image/png" }], undefined, { print: a4 });
  const doc = await PDFDocument.load(await blob.arrayBuffer());
  const sheet = doc.getPage(0);
  assert.deepEqual(sheet.getSize(), { width: 595.28, height: 841.89 });
  const stream = sheet.node.lookup(PDFName.of("Contents"), PDFArray).lookup(0, PDFRawStream);
  const commands = new TextDecoder().decode(decodePDFRawStream(stream).decode());
  const matrices = commands
    .split("\n")
    .filter((line) => line.endsWith(" cm"))
    .map((line) => line.split(" ").slice(0, 6).map(Number));
  const margin = (10 * 72) / 25.4;
  const span = 595.28 - margin * 2;
  assert.ok(
    matrices.some(
      ([, , , , x, y]) => Math.abs(x - margin) < 1e-7 && Math.abs(y - (841.89 - span) / 2) < 1e-7,
    ),
  );
  assert.ok(matrices.some(([w, , , h]) => Math.abs(w - span) < 1e-7 && Math.abs(h - span) < 1e-7));
});

test("impossible dimensions and malformed print presets cannot reach publishing", () => {
  for (const x of [0, Infinity, -1, NaN])
    assert.throws(() => printPlacement(x, 1, a4), /dimensions/);
  const backup = (print: unknown) =>
    validateBackupPreferences({
      "vitrine-studio-v1": JSON.stringify([
        { id: "v", title: "Volume", shelfId: "s", items: [], print },
      ]),
    });
  backup(a4);
  backup(undefined);
  for (const invalid of [
    null,
    [],
    false,
    {},
    { ...a4, paper: "A3" },
    { ...a4, orientation: "sideways" },
    { ...a4, marginMm: -1 },
    { ...a4, marginMm: 150 },
    { ...a4, marginMm: "10" },
  ]) {
    assert.throws(() => backup(invalid), /vitrine-studio-v1/);
    assert.throws(() => printPlacement(1, 1, invalid as PrintPreset), /settings/);
  }
});

test("book sizes keep both minimum margins plus the alternating binding allowance", () => {
  const expected = {
    A5: [419.53, 595.28],
    A6: [297.64, 419.53],
    B5: [498.9, 708.66],
    B6: [354.33, 498.9],
    Digest: [396, 612],
    Trade: [432, 648],
  } as const;
  for (const paper of ["A5", "A6", "B5", "B6", "Digest", "Trade"] as const) {
    for (const side of ["left", "right"] as const) {
      const print = {
        ...a4,
        paper,
        orientation: "portrait",
        binding: { side, extraMm: 15 },
      } as const;
      for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
        const sheet = printPlacement(1800, 1200, print, pageIndex);
        assert.deepEqual([sheet.sheetWidth, sheet.sheetHeight], expected[paper]);
        const left = (side === "left") === (pageIndex % 2 === 0);
        assert.ok(Math.abs(sheet.draw.x - ((left ? 25 : 10) * 72) / 25.4) < 1e-6);
        assert.ok(
          Math.abs(
            sheet.sheetWidth - sheet.draw.x - sheet.draw.width - ((left ? 10 : 25) * 72) / 25.4,
          ) < 1e-6,
        );
        assert.ok(sheet.draw.y >= (10 * 72) / 25.4);
      }
    }
  }
});

test("PDF page matrices alternate binding offsets across chapters, including generated pages", async () => {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const print = { ...a4, paper: "A5", binding: { side: "right", extraMm: 15 } } as const;
  const pages = [undefined, "Part 1", "Part 2", undefined].map((chapter) => ({
    chapter,
    bytes,
    mime: "image/png",
  }));
  const pdf = await chapterPdf(pages, undefined, { print });
  const doc = await PDFDocument.load(await pdf.arrayBuffer());
  const xOffsets = doc.getPages().map((page) => {
    const stream = page.node.lookup(PDFName.of("Contents"), PDFArray).lookup(0, PDFRawStream);
    const command = new TextDecoder()
      .decode(decodePDFRawStream(stream).decode())
      .split("\n")
      .find((line) => line.endsWith(" cm"));
    return Math.round((Number(command?.split(" ")[4]) * 25.4) / 72);
  });
  assert.deepEqual(xOffsets, [10, 25, 10, 25]);
});

test("backup validation rejects malformed and out-of-range binding allowances", () => {
  const check = (binding: unknown) =>
    validateBackupPreferences({
      "vitrine-studio-v1": JSON.stringify([
        { id: "v", title: "Book", shelfId: "s", items: [], print: { ...a4, binding } },
      ]),
    });
  check({ side: "right", extraMm: 5 });
  for (const invalid of [
    null,
    {},
    { side: "left" },
    { side: "right", extraMm: "10" },
    { side: "top", extraMm: 10 },
    { side: "left", extraMm: 200 },
  ])
    assert.throws(() => check(invalid));
});

test("compact and trade presets survive Studio backup validation and landscape PDF readback", async () => {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const [paper, width, height] of [
    ["B6", 498.9, 354.33], ["Digest", 612, 396], ["Trade", 648, 432],
  ] as const) {
    const print = { ...a4, paper, orientation: "landscape", marginMm: 25 } as const;
    validateBackupPreferences({
      "vitrine-studio-v1": JSON.stringify([
        { id: "v", title: "Book", shelfId: "s", items: [], print },
      ]),
    });
    const blob = await chapterPdf([{ bytes, mime: "image/png" }], undefined, { print });
    const pdf = await PDFDocument.load(await blob.arrayBuffer());
    assert.deepEqual(pdf.getPage(0).getSize(), { width, height });
  }
});
