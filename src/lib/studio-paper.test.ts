import assert from "node:assert/strict";
import test from "node:test";
import { getDocument, OPS, Util } from "pdfjs-dist/legacy/build/pdf.mjs";
import { validateBackupPreferences } from "./backup-preferences.ts";
import { chapterPdf } from "./chapter-pdf.ts";

// PDF.js reads the finished PDF independently of the PDF writer. Check
// physical trim sizes in millimetres, including the distinct ISO formats.
const sizes = [
  ["JISB5", 182, 257],
  ["JISB6", 128, 182],
  ["Comic", 6.625 * 25.4, 10.25 * 25.4],
  ["B5", 176, 250],
  ["B6", 125, 176],
] as const;
const square = {
  mime: "image/png",
  bytes: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
    "base64",
  ),
};
function checkMm(points: number, expected: number) {
  const measured = (points * 25.4) / 72;
  assert.ok(Math.abs(measured - expected) < 0.01, `Expected ${expected} mm, got ${measured} mm`);
}

for (const [paper, short, long] of sizes) {
  test(`Studio ${paper} keeps trim, artwork and mirrored binding in exported PDFs`, async () => {
    for (const orientation of ["portrait", "landscape"] as const) {
      const print = {
        paper,
        orientation,
        marginMm: 10,
        binding: { side: "left", extraMm: 15 },
      } as const;
      validateBackupPreferences({
        "vitrine-studio-v1": JSON.stringify([
          { id: "v", title: "Proof", shelfId: "s", items: [], print },
        ]),
      });
      const pdf = await chapterPdf([square, square], undefined, { print });
      const task = getDocument({ data: new Uint8Array(await pdf.arrayBuffer()) });
      try {
        const doc = await task.promise;
        assert.equal(doc.numPages, 2);
        for (const number of [1, 2]) {
          const page = await doc.getPage(number);
          const { width, height } = page.getViewport({ scale: 1 });
          checkMm(width, orientation === "portrait" ? short : long);
          checkMm(height, orientation === "portrait" ? long : short);
          const { fnArray, argsArray } = await page.getOperatorList();
          const paint = fnArray.indexOf(OPS.paintImageXObject);
          assert.ok(paint >= 0, "Missing printed artwork");
          let matrix = [1, 0, 0, 1, 0, 0];
          for (let i = 0; i < paint; i++) {
            if (fnArray[i] === OPS.transform) matrix = Util.transform(matrix, argsArray[i]);
          }
          const [w, skewY, skewX, h, x, y] = matrix;
          assert.equal(skewX, 0);
          assert.equal(skewY, 0);
          assert.ok(w > 0 && Math.abs(w - h) < 0.001);
          // The square touches the binding and outer margins in portrait,
          // and the top and bottom margins in landscape.
          if (orientation === "portrait") {
            checkMm(x, number === 1 ? 25 : 10);
            checkMm(width - x - w, number === 1 ? 10 : 25);
          } else {
            checkMm(y, 10);
            checkMm(height - y - h, 10);
            checkMm(x - (width - x - w), number === 1 ? 15 : -15);
          }
        }
      } finally {
        await task.destroy();
      }
    }
  });
}
