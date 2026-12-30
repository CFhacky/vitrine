"""Check actual PDF pixels against an independent camera-orientation reader.

Run from the checkout with Python 3, Pillow, PyMuPDF and Node 22.16+.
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
        photo.save(folder / f"{orientation}.jpg", exif=tags, quality=95)


def check(folder):
    with pymupdf.open(folder / "volume.pdf") as doc:
        assert len(doc) == 8
        for index, page in enumerate(doc, 1):
            with Image.open(folder / f"{index}.jpg") as source:
                expected = ImageOps.exif_transpose(source)
                image, = page.get_images()
                embedded = doc.extract_image(image[0])["image"]
                with Image.open(BytesIO(embedded)) as stored:
                    assert stored.tobytes() == source.tobytes(), "JPEG recompressed"
                actual = page.get_pixmap()
                assert (actual.width, actual.height) == expected.size, index
                for x in (20, actual.width - 20):
                    for y in (20, actual.height - 20):
                        error = max(abs(a - b) for a, b in zip(actual.pixel(x, y), expected.getpixel((x, y))))
                        assert error < 5, (index, x, y, error)
        assert b"private-camera-marker" not in (folder / "volume.pdf").read_bytes()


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
        const pdf = await chapterPdf(pages);
        await writeFile(folder + '/volume.pdf', new Uint8Array(await pdf.arrayBuffer()));
    """, tmp], check=True)
    check(Path(tmp))
    print("PASS 8 camera orientations, 32 corner colors, unchanged JPEG pixels, removed artist marker")
