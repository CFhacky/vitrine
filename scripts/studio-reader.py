"""Independent Studio readback for scripts/library-browser.mjs --mupdf.

Requires Python 3 with PyMuPDF (tested with 1.26.6). The browser fixture
supplies only its own downloads. No cabinet files or user paths are needed.
"""

import sys
from math import isclose
from pathlib import Path

import pymupdf


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def close(actual, expected):
    return isclose(actual, expected, abs_tol=0.01)


def check_pdf(doc, layout, count):
    check(doc.page_count == count, f"{layout} sheet count")
    check(not doc.is_repaired, f"{layout} required reader repair")
    check(doc.metadata["title"] == "Volume Zero", f"{layout} title")
    check(
        doc.get_toc() == [[1, "Chapter 2", 2], [1, "Chapter 1", count - 6]],
        f"{layout} outline labels and destinations",
    )
    for index, page in enumerate(doc):
        name = f"{layout} sheet {index + 1}"
        image, = page.get_image_info()
        x0, y0, x1, y1 = image["bbox"]
        w, h = page.rect.width, page.rect.height
        check(0 <= x0 < x1 <= w and 0 <= y0 < y1 <= h, f"{name} clipping")
        check(close((x1 - x0) / (y1 - y0), image["width"] / image["height"]), f"{name} aspect")
        if layout == "letter":
            check(close(w, 792) and close(h, 612), f"{name} paper")
            check(close(min(x0, y0, w - x1, h - y1), 15 * 72 / 25.4), f"{name} margins")
        elif layout == "duplex":
            check(close(w, 419.53) and close(h, 595.28), f"{name} paper")
            # Right-side binding starts on the generated title sheet.
            extra = (w - x1) - x0
            check(close(extra, (-1) ** index * 15 * 72 / 25.4), f"{name} binding")
        else:
            check((w, h) == (image["width"], image["height"]), f"{name} dimensions")
        pixmap = page.get_pixmap()
        check(not pixmap.is_unicolor, f"{name} blank")


def main(root):
    for layout in ("letter", "image", "duplex"):
        with pymupdf.open(root / f"{layout}.pdf") as doc:
            check_pdf(doc, layout, 14)
    with pymupdf.open(root / "spread.pdf") as pdf, pymupdf.open(root / "spread.cbz") as cbz:
        check_pdf(pdf, "spread", 13)
        check(cbz.page_count == pdf.page_count, "CBZ sheet count")
        for index, page in enumerate(pdf):
            expected = page.get_pixmap()
            # The CBZ reader assumes 96 dpi. Match its scale to the PDF's 72 dpi.
            actual = cbz[index].get_pixmap(matrix=pymupdf.Matrix(96 / 72, 96 / 72))
            check((expected.width, expected.height) == (actual.width, actual.height),
                  f"CBZ dimensions on sheet {index + 1}")
            check(expected.samples == actual.samples, f"CBZ pixels on sheet {index + 1}")
        check(pdf[1].rect.width == 483, "RTL spread width")
    print(f"PASS PyMuPDF {pymupdf.__version__} rendered 55 PDF sheets across four layouts, "
          "verified bookmarks, margins and duplex binding, and matched 13 CBZ pages pixel for pixel.")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
