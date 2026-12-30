"""Independent reader for the synthetic split-study.mjs outputs only."""

import hashlib
import json
import struct
import sys
import zipfile
import zlib
from pathlib import Path

import pymupdf


def check_part(archive, info, hashes, start, stop):
    """Read and release one PDF before opening the next."""
    first = start // 10 + 1
    last = stop // 10
    stem = (
        f"Chapter-{first:03d}" if first == last
        else f"batch-study-ch-{first}-{last}"
    )
    assert info.filename == f"{first:04d}-{stem}.pdf", info.filename
    # Each synthetic part contains at most 100 768x1024 JPEGs.
    assert 0 < info.file_size <= 64 * 1024 * 1024, info.filename
    data = archive.read(info)
    assert len(data) == info.file_size and zlib.crc32(data) == info.CRC, info.filename
    with pymupdf.open(stream=data, filetype="pdf") as pdf:
        assert not pdf.is_repaired, info.filename
        assert pdf.metadata["title"] == "Batch study", info.filename
        assert len(pdf) == stop - start, info.filename
        targets = [page for _, _, page in pdf.get_toc()]
        assert targets == list(range(1, len(pdf) + 1, 10)), (info.filename, targets)
        for index, page in enumerate(pdf, start):
            images = page.get_images()
            assert len(images) == 1, (info.filename, index)
            # An image can survive in Resources even when no page content
            # paints it. Require a draw operation intersecting the page too.
            painted = page.get_image_info()
            assert len(painted) == 1, (info.filename, index, "expected one drawn image")
            assert page.rect.intersects(pymupdf.Rect(painted[0]["bbox"])), (
                info.filename, index, "image outside page"
            )
            raw = pdf.xref_stream_raw(images[0][0])
            assert hashlib.sha256(raw).hexdigest() == hashes[index], (info.filename, index)


def main():
    if not __debug__:
        raise RuntimeError("Run without Python optimization to enable verification.")
    if len(sys.argv) != 4 or sys.argv[3] not in ("classic", "zip64"):
        raise ValueError("Expected an archive path, pages per part and classic or zip64.")
    path = Path(sys.argv[1])
    size = int(sys.argv[2])
    hashes = json.load(sys.stdin)
    assert size in (10, 100) and hashes and len(hashes) % 10 == 0
    count = (len(hashes) + size - 1) // size
    # Both synthetic writers use a conventional tail without a comment.
    with path.open("rb") as stream:
        stream.seek(-98, 2)
        tail = stream.read()
    assert tail[-22:-18] == b"PK\x05\x06" and tail[-2:] == b"\x00\x00"
    if sys.argv[3] == "zip64":
        assert tail[:4] == b"PK\x06\x06" and tail[56:60] == b"PK\x06\x07"
        assert struct.unpack_from("<Q", tail, 32)[0] == count
    else:
        assert tail[56:60] != b"PK\x06\x07", "unexpected ZIP64 locator"
    with zipfile.ZipFile(path) as archive:
        assert len(archive.infolist()) == count
        for index, info in enumerate(archive.infolist()):
            check_part(archive, info, hashes, index * size, min((index + 1) * size, len(hashes)))
    print(json.dumps({"outputBytes": path.stat().st_size, "files": count,
                      "checked": len(hashes), "reader": "zipfile + PyMuPDF"}))


if __name__ == "__main__":
    main()
