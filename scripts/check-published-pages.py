"""Check both rasterizers against the fixture's independent page number marks."""

from pathlib import Path
import subprocess
import sys

import pymupdf


def check_marks(index, samples, reader):
    # 768 x 1024 at quarter scale. The upper and lower bars encode the
    # one-based page number and its inverse, including three fixed bits.
    for y, target in [(8, 0xA00 | index), (248, (0xA00 | index) ^ 0xFFF)]:
        cells = [samples[y * 192 + x] for x in range(8, 192, 16)]
        if any(16 < shade < 239 for shade in cells):
            raise ValueError(f"{reader} indistinct mark at page {index}")
        if sum((shade < 128) << i for i, shade in enumerate(cells)) != target:
            raise ValueError(f"{reader} wrong page or orientation at {index}")


def check(path, count):
    with pymupdf.open(path, filetype="pdf") as doc:
        if doc.is_repaired or doc.page_count != count:
            raise ValueError("Unexpected PDF recovery or sheet count")
        expected = [[1, f"Chapter {n // 12 + 1}", n + 1] for n in range(0, count, 12)]
        if doc.get_toc() != expected:
            raise ValueError("Chapter outline mismatch")
        for index, page in enumerate(doc, 1):
            pix = page.get_pixmap(matrix=pymupdf.Matrix(0.25, 0.25), colorspace=pymupdf.csGRAY)
            if (pix.width, pix.height) != (192, 256):
                raise ValueError(f"MuPDF sheet {index} has wrong dimensions")
            check_marks(index, pix.samples, "MuPDF")

    # Read one PGM at a time. Avoid creating hundreds of temporary bitmaps.
    args = ["pdftoppm", "-gray", "-scale-to", "256", str(path)]
    with subprocess.Popen(args, stdout=subprocess.PIPE) as proc:
        for index in range(1, count + 1):
            if proc.stdout.read(15) != b"P5\n192 256\n255\n":
                raise ValueError(f"Poppler sheet {index} missing or wrong dimensions")
            samples = proc.stdout.read(192 * 256)
            if len(samples) != 192 * 256:
                raise ValueError(f"Poppler sheet {index} truncated")
            check_marks(index, samples, "Poppler")
        if proc.stdout.read(1) or proc.wait():
            raise ValueError("Additional Poppler sheets or rendering failure")
    print(f"PASS MuPDF and Poppler verified {count} page marks, orientation and dimensions. "
          f"MuPDF checked all {len(expected)} chapter destinations.")


if __name__ == "__main__":
    check(Path(sys.argv[1]), int(sys.argv[2]))
