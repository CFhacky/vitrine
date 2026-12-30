// The catalog describes encoded pixels. Verify display axes independently.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { previewTransfer } from "../src/desktop/transfer.ts";
import { decodeBackup } from "../src/lib/backup.ts";
import { openOfflineBook } from "../src/desktop/offline-book.ts";

async function withCameraSnapshot(page, check) {
  const jpeg = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 120;
      canvas.height = 80;
      const ctx = canvas.getContext("2d");
      ["red", "lime", "blue", "yellow"].forEach((color, index) => {
        ctx.fillStyle = color;
        ctx.fillRect((index % 2) * 60, Math.floor(index / 2) * 40, 60, 40);
      });
      return canvas.toDataURL("image/jpeg", 0.95).split(",")[1];
    }),
    "base64",
  );
  const home = await mkdtemp(join(tmpdir(), "vitrine-camera-"));
  const source = join(home, "source"),
    root = join(home, "catalog");
  try {
    await mkdir(source);
    await mkdir(root);
    const originals = [];
    for (let n = 1; n <= 8; n++) {
      // APP1, little-endian TIFF, one primary-directory orientation tag.
      const exif = Buffer.from(
        "ffe1002245786966000049492a0008000000010012010300010000000000000000000000",
        "hex",
      );
      exif.writeUInt16LE(n, 28);
      const bytes = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
      await writeFile(join(source, n + ".jpg"), bytes);
      originals.push(bytes);
    }
    const writer = await openLocalLibrary(root, source);
    let saved;
    try {
      await writer.ingest(
        originals.map((_, i) => i + 1 + ".jpg"),
        "copy",
      );
      saved = await writer.snapshot(home);
    } finally {
      writer.close();
    }
    await rm(source, { recursive: true });
    await rm(root, { recursive: true });
    assert.equal((await verifyRecoverySnapshot(saved.directory, saved.catalogDigest)).objects, 8);
    const offline = await openLocalLibrary(saved.directory);
    let transfer;
    try {
      transfer = await previewTransfer(offline, "Camera");
      const { pages } = await decodeBackup(transfer);
      assert.equal(pages.length, 8);
      for (const [i, item] of pages.entries()) {
        assert.deepEqual(
          [item.width, item.height],
          i < 4 ? [120, 80] : [80, 120],
          "Transfer EXIF " + (i + 1),
        );
        assert.deepEqual(Buffer.from(await item.blob.arrayBuffer()), originals[i]);
      }
    } finally {
      offline.close();
    }
    await check(saved.directory, originals, transfer);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function checkOfflineOrientation(page) {
  await withCameraSnapshot(page, async (directory, originals) => {
    const book = await openOfflineBook(directory);
    const expected = ["RGBY", "GRYB", "YBGR", "BYRG", "RBGY", "BRYG", "YGBR", "GYRB"];
    try {
      for (let n = 1; n <= 8; n++) {
        const { bytes, mime } = await book.read(n);
        assert.equal(mime, "image/jpeg");
        assert.deepEqual(bytes, originals[n - 1]);
        const pixels = await page.evaluate(
          async ({ data, mime }) => {
            const blob = new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], {
              type: mime,
            });
            const canvas = document.createElement("canvas");
            const reader = window.renderer.createOfflineRenderer(canvas, async () => blob);
            try {
              await reader.show(1);
              const { width, height } = canvas;
              const ctx = canvas.getContext("2d");
              let colors = "";
              for (const y of [20, height - 20])
                for (const x of [20, width - 20]) {
                  const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
                  const key = +(r > 127) + 2 * (g > 127) + 4 * (b > 127);
                  colors += "?RGYB"[key] ?? "?";
                }
              return [width, height, colors];
            } finally {
              reader.dispose();
            }
          },
          { data: bytes.toString("base64"), mime },
        );
        assert.deepEqual(
          pixels,
          [...(n < 5 ? [120, 80] : [80, 120]), expected[n - 1]],
          "EXIF " + n,
        );
      }
    } finally {
      book.close();
    }
  });
  console.log(
    "PASS disconnected JPEG recovery and native transfer, 8 camera orientations and 32 corner samples.",
  );
}

// Use the real backup picker twice, in separate profiles. Reload before
// sampling so a correct in-memory preview cannot hide stale IndexedDB rows.
export async function checkCameraBackup(page, freshPage) {
  await withCameraSnapshot(page, async (_directory, originals, transfer) => {
    const restore = async (input) => {
      const target = await freshPage();
      const click = (name) => target.getByRole("button", { name, exact: true }).click();
      await click("Cabinet backup");
      await target.locator("input[accept='.vitrine']").setInputFiles(input);
      await click("Restore into empty cabinet");
      await target.locator(".vt-volume").first().waitFor();
      await target.reload();
      await target.locator(".vt-volume").first().waitFor();
      const rows = await target.evaluate(async () => {
        const c = window.cabinet;
        const pieces = c
          .getCabinetSnapshot()
          .pieces.slice()
          .sort((a, b) => a.order - b.order);
        return Promise.all(
          pieces.map(async (p) => {
            const blob = c.pieceBlob(p.id);
            const image = await createImageBitmap(blob);
            try {
              return {
                declared: [p.width, p.height],
                decoded: [image.width, image.height],
                bytes: Array.from(new Uint8Array(await blob.arrayBuffer())),
              };
            } finally {
              image.close();
            }
          }),
        );
      });
      assert.equal(rows.length, 8);
      for (const [i, row] of rows.entries()) {
        assert.deepEqual(row.declared, row.decoded, "Stored camera dimensions " + (i + 1));
        assert.deepEqual(row.decoded, i < 4 ? [120, 80] : [80, 120]);
        assert.deepEqual(Buffer.from(row.bytes), originals[i]);
      }
      return target;
    };
    const first = await restore({
      name: "camera.vitrine",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(await transfer.arrayBuffer()),
    });
    await first.getByRole("button", { name: "Cabinet backup", exact: true }).click();
    const [copy] = await Promise.all([
      first.waitForEvent("download"),
      first.getByRole("button", { name: "Download backup", exact: true }).click(),
    ]);
    const second = await restore(await copy.path());
    await copy.delete();
    await first.close();
    await second.close();
  });
  console.log(
    "PASS native camera transfer, two empty-profile restores, full backup and 8 JPEGs after both reloads.",
  );
}
