"""Read the synthetic Studio CBZ with Python's ZIP reader and Pillow."""
import hashlib
import io
import json
import sys
import zipfile
from xml.etree import ElementTree

from PIL import Image


def check(path):
    with zipfile.ZipFile(path) as book:
        pages = sorted(name for name in book.namelist() if name.endswith(".png"))
        manifest, = [name for name in book.namelist() if name.endswith("/manifest.json")]
        info, = [name for name in book.namelist() if name.endswith("/ComicInfo.xml")]
        chapter, = json.loads(book.read(manifest))["chapters"]
        if len(pages) != 1001 or ElementTree.fromstring(book.read(info)).findtext("PageCount") != "1001":
            raise ValueError("Incorrect page count")
        for index, (name, row) in enumerate(zip(pages, chapter["pages"], strict=True)):
            data = book.read(name)
            if name != row["file"] or hashlib.sha256(data).hexdigest() != row["sha256"]:
                raise ValueError(f"Page {index + 1} expected {row['file']}, found {name}")
            with Image.open(io.BytesIO(data)) as image:
                if image.convert("RGB").getpixel((0, 0)) != (index >> 8, index & 255, 64):
                    raise ValueError(f"Incorrect artwork at page {index + 1}")
    print("PASS 1,001 Studio CBZ pages in lexical order, pixel IDs, hashes and ComicInfo count.")


if __name__ == "__main__":
    check(sys.argv[1])
