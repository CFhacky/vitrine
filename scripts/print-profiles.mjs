import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";

// Exercise real PNG/JPEG decoding, white paper compositing and the report
// download. These generated test sheets are not a representative art corpus.
export async function checkPrintProfiles(page) {
  const labels = [
    ["monochrome", "varied", false],
    ["colour", "varied", false],
    ["limited colour", "varied", false],
    ["monochrome", "near white", false],
    ["monochrome", "near black", false],
    ["monochrome", "low contrast", false],
    ["monochrome", "varied", true],
    ["colour", "varied", true],
  ];
  const pages = await page.evaluate(() => {
    const result = [];
    for (let i = 0; i < 6; i++) {
      for (let kind = 0; kind < 8; kind++) {
        const canvas = document.createElement("canvas");
        const w = (canvas.width = 256 + 64 * i);
        const h = (canvas.height = i % 2 ? w * 0.75 : w * 1.5);
        const ctx = canvas.getContext("2d");
        if (kind < 6) {
          ctx.fillStyle = kind === 4 ? "#040404" : kind === 5 ? "#848484" : "#fefefe";
          ctx.fillRect(0, 0, w, h);
        }
        if (![3, 4].includes(kind)) {
          ctx.fillStyle = kind === 5 ? "#7d7d7d" : "#121212";
          for (let y = 0; y < 3; y++) {
            ctx.fillRect(w / 8, h / 12 + (y * h) / 3, w * 0.75, h / 5);
            ctx.fillStyle = kind === 5 ? "#838383" : "#262626";
          }
          if ([1, 2, 7].includes(kind)) {
            ctx.fillStyle = i % 2 ? "#aa0130" : "#0636b0";
            ctx.beginPath();
            ctx.arc(w / 2, h / 2, Math.min(w, h) * (kind === 2 ? 0.08 : 0.31), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        const jpeg = kind < 6 && i % 2;
        const bytes = canvas.toDataURL(jpeg ? "image/jpeg" : "image/png", 0.93).split(",")[1];
        result.push({ bytes, extension: jpeg ? "jpg" : "png" });
      }
    }
    return result;
  });
  const archive = new JSZip();
  for (const [i, item] of pages.entries())
    archive.file(String(i + 1).padStart(3, "0") + "." + item.extension, item.bytes, {
      base64: true,
    });
  await page.locator('input[accept*=".cbz"]').setInputFiles({
    name: "Profile study.cbz",
    mimeType: "application/zip",
    buffer: await archive.generateAsync({ type: "nodebuffer" }),
  });
  await page.locator(".vt-volume").first().waitFor();
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await click("Studio");
  await click("Add all");
  await click("Check pages");
  await click("Run review");
  const [download] = await Promise.all([page.waitForEvent("download"), click("Download report")]);
  const report = JSON.parse(await readFile(await download.path(), "utf8"));
  assert.equal(report.total, 48);
  for (const [i, row] of report.rows.entries()) {
    const { palette, tone, transparent } = row.originalProfile;
    assert.deepEqual(
      [palette, tone, transparent],
      labels[i % 8],
      "Generated test sheet " + (i + 1),
    );
    assert.equal(row.issues.length, i % 8 >= 3 ? 1 : 0);
  }
  assert.deepEqual(report.originals, {
    colour: 12,
    limitedColour: 6,
    monochrome: 30,
    unsampled: 0,
  });
  assert.equal(report.flagged, 30);
  await page.close();
  console.log(
    "PASS 48 labelled PNG/JPEG print samples including limited colour, low contrast, transparency and near-blank sheets.",
  );
}
