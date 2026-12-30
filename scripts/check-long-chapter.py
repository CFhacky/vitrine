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
        images = [name for name in book.namelist() if name.endswith(".png")]
        pages = sorted(images)
        if pages != images or len(set(pages)) != len(pages):
            raise ValueError("Duplicate pages or ZIP entry order disagrees with lexical order")
        manifest, = [name for name in book.namelist() if name.endswith("/manifest.json")]
        info, = [name for name in book.namelist() if name.endswith("/ComicInfo.xml")]
        metadata = json.loads(book.read(manifest))
        chapter, = metadata["chapters"]
        xml = ElementTree.fromstring(book.read(info))
        if chapter["sourcePage"] or xml.findtext("Web"):
            raise ValueError("Default export disclosed a chapter address")
        counts = (len(pages), metadata["pageCount"], chapter["pageCount"], int(xml.findtext("PageCount")))
        if counts != (1001,) * 4 or metadata["chapterCount"] != 1:
            raise ValueError("Incorrect page count")
        for index, (name, row) in enumerate(zip(pages, chapter["pages"], strict=True)):
            data = book.read(name)
            if row["sourceUrl"] or row["index"] != index + 1 or row["bytes"] != len(data):
                raise ValueError(f"Incorrect manifest metadata at page {index + 1}")
            if name != row["file"] or hashlib.sha256(data).hexdigest() != row["sha256"]:
                raise ValueError(f"Page {index + 1} expected {row['file']}, found {name}")
            with Image.open(io.BytesIO(data)) as image:
                if image.size != (8, 8) or image.size != (row["width"], row["height"]) or row["mime"] != "image/png":
                    raise ValueError(f"Incorrect source dimensions or MIME at page {index + 1}")
                expected = (index >> 8, index & 255, 64)
                if image.convert("RGB").getcolors(1) != [(64, expected)]:
                    raise ValueError(f"Incorrect artwork at page {index + 1}")
    print("PASS 1,001 Studio CBZ pages in lexical order, pixel IDs, hashes and ComicInfo count.")


if __name__ == "__main__":
    check(sys.argv[1])
