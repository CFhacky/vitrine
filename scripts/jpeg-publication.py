"""Check actual PDF pixels against an independent camera-orientation reader.

Run from the checkout with Python 3, Pillow, PyMuPDF and Node 22.16+.
Set VITRINE_BROWSER=chromium, firefox or webkit to exercise browser embedding.
"""
import subprocess
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

import pymupdf
from PIL import Image, ImageOps


def generate(folder):
    photo = Image.new("RGB", (120, 80))
    for index, color in enumerate(("red", "green", "blue", "yellow")):
        x, y = 60 * (index % 2), 40 * (index // 2)
        photo.paste(color, (x, y, x + 60, y + 40))
    for orientation in range(1, 9):
        tags = Image.Exif()
        tags[274] = orientation
        tags[315] = "private-camera-marker"
        output = folder / f"{orientation}.jpg"
        photo.save(output, exif=tags, quality=95, progressive=orientation % 2 == 0)
        if orientation % 2 == 0:
            data = output.read_bytes()
            second_scan = data.index(b"\xff\xda", data.index(b"\xff\xda") + 2)
            note = b"private-camera-note"
            comment = b"\xff\xfe" + (len(note) + 2).to_bytes(2, "big") + note
            output.write_bytes(data[:second_scan] + comment + data[second_scan:] + b"private-trailer")


def check(folder, binding=None):
    output = folder / f"{binding or 'volume'}.pdf"
    with pymupdf.open(output) as doc:
        assert len(doc) == 8
        for index, page in enumerate(doc, 1):
            with Image.open(folder / f"{index}.jpg") as source:
                expected = ImageOps.exif_transpose(source)
                image, = page.get_images()
                embedded = doc.extract_image(image[0])["image"]
                with Image.open(BytesIO(embedded)) as stored:
                    assert stored.tobytes() == source.tobytes(), "JPEG recompressed"
                actual = page.get_pixmap()
                w, h = expected.size
                if binding:
                    sheet = (792, 612) if w > h else (612, 792)
                    margin = 10 * 72 / 25.4
                    gutter = 15 * 72 / 25.4
                    scale = min((sheet[0] - 2 * margin - gutter) / w, (sheet[1] - 2 * margin) / h)
                    shift = gutter if (binding == "left") == (index % 2 == 1) else -gutter
                    left = (sheet[0] - scale * w + shift) / 2
                    top = (sheet[1] - scale * h) / 2
                else:
                    sheet, left, top, scale = expected.size, 0, 0, 1
                assert (actual.width, actual.height) == sheet, index
                painted, = page.get_image_info()
                box = (left, top, left + w * scale, top + h * scale)
                assert all(abs(a - b) < 0.01 for a, b in zip(painted["bbox"], box)), (index, painted["bbox"], box)
                for x in (20, w - 20):
                    for y in (20, h - 20):
                        pixel = actual.pixel(round(left + scale * x), round(top + scale * y))
                        error = max(abs(a - b) for a, b in zip(pixel, expected.getpixel((x, y))))
                        assert error < 5, (index, x, y, error)
        content = output.read_bytes()
        for marker in (b"private-camera-marker", b"private-camera-note", b"private-trailer"):
            assert marker not in content, marker


if not __debug__:
    raise RuntimeError("Run without Python optimization to enable verification.")


with TemporaryDirectory() as tmp:
    generate(Path(tmp))
    subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e", """
        import { readFile, writeFile } from 'node:fs/promises';
        import { chapterPdf } from './src/lib/chapter-pdf.ts';
        const folder = process.argv[1];
        const pages = [];
        for (let n = 1; n <= 8; n++) {
          const source = await readFile(folder + '/' + n + '.jpg');
          pages.push({ bytes: new Uint8Array(source), mime: 'image/jpeg' });
        }
        let browser;
        try {
          let page;
          if (process.env.VITRINE_BROWSER) {
            const { launchFixtureBrowser } = await import('./scripts/fixture-browser.mjs');
            const { build } = await import('vite');
            const bundle = await build({
              configFile: false, logLevel: 'error',
              build: { write: false, lib: {
                entry: 'src/lib/chapter-pdf.ts', name: 'publisher', formats: ['iife'],
              }},
            });
            browser = await launchFixtureBrowser();
            page = await browser.newPage({offline:true});
            await page.route('**/*', route => route.abort());
            const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
            await page.addScriptTag({content:output.find(file => file.isEntry).code});
          }
          for (const side of [undefined, 'left', 'right']) {
            const print = side && {
              paper: 'Letter', orientation: 'auto', marginMm: 10, binding: {side, extraMm: 15},
            };
            const bytes = page
              ? await page.evaluate(async ({images,print}) => {
                  const pages = images.map(data => ({bytes:Uint8Array.from(data),mime:'image/jpeg'}));
                  const pdf = await window.publisher.chapterPdf(pages, undefined, {print});
                  return Array.from(new Uint8Array(await pdf.arrayBuffer()));
                }, {images: pages.map(p => Array.from(p.bytes)), print})
              : await (await chapterPdf(pages, undefined, {print})).arrayBuffer();
            await writeFile(folder + '/' + (side || 'volume') + '.pdf', new Uint8Array(bytes));
          }
        } finally {
          await browser?.close();
        }
    """, tmp], check=True)
    for side in (None, "left", "right"):
        check(Path(tmp), side)
    print("PASS 8 camera orientations, both duplex bindings, 96 corner colors, unchanged JPEG pixels, removed artist, progressive comments and trailers")
