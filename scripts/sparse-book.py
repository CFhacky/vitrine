"""Write a real ZIP64 page beyond 4 GiB for book-browser.mjs --sparse."""
import io
import json
import os
import sys
import zipfile

path = sys.argv[1]
page = sys.stdin.buffer.read()
if not page.startswith(b"\x89PNG\r\n\x1a\n"):
    raise ValueError("Expected a synthetic PNG")
padding = bytes(4 * 1024**2)


class SparseFile(io.FileIO):
    def write(self, data):
        # zipfile calculates the true CRC. Only skip the known zero buffer.
        if data is padding:
            self.seek(len(data), os.SEEK_CUR)
            return len(data)
        if len(data) >= len(padding):
            raise OSError("Unexpected large non-sparse write")
        written = super().write(data)
        if written != len(data):
            raise OSError("Short fixture write")
        return written


with SparseFile(path, "x+") as output:
    output.seek(len(padding))
    output.write(b"x")
    if getattr(os.fstat(output.fileno()), "st_blocks", 8192) * 512 >= len(padding):
        raise OSError("This volume does not report sparse allocation")
    output.seek(0)
    output.truncate()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
        archive.writestr("Chapter 1/1.png", page)
        with archive.open("other/padding.bin", "w", force_zip64=True) as entry:
            for _ in range(1024):
                entry.write(padding)
        archive.writestr("Chapter 2/2.png", page)

stat = os.stat(path)
if stat.st_blocks * 512 > 1024**2:
    raise OSError("Unexpected sparse fixture allocation")
with zipfile.ZipFile(path, "r") as archive:
    last = archive.getinfo("Chapter 2/2.png")
    if last.header_offset <= 2**32 or archive.read(last) != page:
        raise ValueError("Invalid ZIP64 page offset or bytes")
    print(json.dumps({"offset": last.header_offset, "allocated": stat.st_blocks * 512}))
