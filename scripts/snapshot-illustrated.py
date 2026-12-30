"""Disposable illustrated recovery benchmark. Run from the checkout on Linux.

python3 scripts/snapshot-illustrated.py requires Pillow and Node 22.16+.
All test data stays on /dev/shm. Fresh processes use a warm memory filesystem.
Reported host timings exclude process startup, test generation and Pillow reads.
"""
import hashlib
import json
import random
import shutil
import sqlite3
import subprocess
import tempfile
import time
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, __version__ as pillow_version

MIB = 1024 * 1024
PAGES = 120
REPLACED = 12


def illustration(number):
    rng = random.Random(number)
    width, height = (1200, 900) if number % 4 == 0 else (900, 1200)
    canvas = Image.new("RGB", (width, height), "#eee6d9")
    draw = ImageDraw.Draw(canvas)
    for top in range(24, height - 24, height // 3):
        bottom = top + height // 3 - 48
        sky = (rng.randrange(60, 145), rng.randrange(110, 170), rng.randrange(150, 215))
        draw.rectangle((24, top, width - 24, bottom), sky)
        x = rng.randrange(85, width - 85)
        draw.ellipse((x - 44, top + 28, x + 44, top + 116), "#f4d19a")
        for layer in range(4):
            ridge = [(x, top + 45 + layer * 36 + rng.randrange(65))
                     for x in range(24, width - 23, 12)]
            shade = 115 - 24 * layer
            draw.polygon([(24, bottom), *ridge, (width - 24, bottom)],
                         (shade, shade + 20, shade + 43))
        draw.rectangle((24, top, width - 24, bottom), outline="#1a2830", width=5)
    data = BytesIO()
    canvas.save(data, "PNG" if number % 5 == 0 else "JPEG", quality=91, progressive=number % 2 == 0)
    return data.getvalue()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pixels(data):
    with Image.open(BytesIO(data)) as image:
        return image.size, digest(image.convert("RGB").tobytes())


def host(script, payload):
    run = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
        text=True, input=json.dumps(payload), capture_output=True,
    )
    if run.returncode:
        raise RuntimeError(run.stderr)
    return json.loads(run.stdout)


PREPARE = """
import {readFileSync} from 'node:fs';
import {rename} from 'node:fs/promises';
import {join} from 'node:path';
import {openLocalLibrary} from './src/desktop/local-library.ts';
const {home, names, retired} = JSON.parse(readFileSync(0, 'utf8'));
const source = join(home, 'source');
const db = await openLocalLibrary(join(home, 'live'), source);
try {
  await db.ingest(retired, 'copy');
  for (const name of retired) await rename(join(home, 'updated', name), join(source, name));
  await db.ingest(names, 'copy');
  const start = performance.now();
  const saved = await db.snapshot(home);
  console.log(JSON.stringify({...saved, node: process.version, snapshotMs: Math.round(performance.now()-start)}));
} finally {
  db.close();
}
"""

RECOVER = """
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {verifyRecoverySnapshot} from './src/desktop/local-library.ts';
import {openOfflineBook} from './src/desktop/offline-book.ts';
const {directory, catalogDigest, hashes, revisions} = JSON.parse(readFileSync(0, 'utf8'));
const start = performance.now();
const counts = await verifyRecoverySnapshot(directory, catalogDigest);
assert.deepEqual(counts, {objects: revisions, revisions, references: 0, queued: 0});
const verified = performance.now();
const book = await openOfflineBook(directory);
try {
  assert.equal(book.pages.length, hashes.length);
  for (const [i, hash] of hashes.entries()) {
    const {bytes} = await book.read(i+1);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  }
  console.log(JSON.stringify({
    verifyMs: Math.round(verified-start), openAndReadMs: Math.round(performance.now()-verified),
    peakHostKiB: process.resourceUsage().maxRSS, latest: hashes.length,
  }));
} finally {
  book.close();
}
"""


def check_with_pillow(directory, history):
    # Read the frozen catalog with Python SQLite before any host opens it.
    uri = (directory / "catalog.sqlite").as_uri() + "?mode=ro&immutable=1"
    db = sqlite3.connect(uri, uri=True)
    try:
        rows = db.execute(
            "SELECT name, digest, bytes, width, height FROM history ORDER BY revision"
        ).fetchall()
        assert len(rows) == len(history)
        for row, expected in zip(rows, history):
            name, checksum, size, width, height = row
            assert (name, checksum) == expected[:2]
            data = (directory / "objects" / checksum).read_bytes()
            assert len(data) == size and digest(data) == checksum
            assert pixels(data) == ((width, height), expected[2])
    finally:
        db.close()


def allocated(home):
    return sum(path.stat().st_blocks * 512 for path in home.rglob("*"))


def main(home):
    for folder in ("source", "updated", "live"):
        (home / folder).mkdir()
    names = [f"Chapter {n // 10 + 1}/{n % 10 + 1}.{'png' if n % 5 == 0 else 'jpg'}"
             for n in range(PAGES)]
    history = []
    total = 0
    for n in [*range(REPLACED), *range(PAGES)]:
        new = len(history) >= REPLACED
        data = illustration(n + (1000 if new else 0))
        total += len(data)
        # At most three equivalent object sets coexist. Keep headroom for
        # block rounding, the catalog, the write-ahead log and staging.
        if total > 16 * MIB:
            raise RuntimeError("Illustrations exceed the scratch budget")
        path = home / ("updated" if new and n < REPLACED else "source") / names[n]
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
        history.append((names[n], digest(data), pixels(data)[1]))
    assert len({row[1] for row in history}) == len(history)
    saved = host(PREPARE, {"home": str(home), "names": names, "retired": names[:REPLACED]})
    assert saved["objects"] == saved["revisions"] == len(history)
    assert saved["bytes"] == total
    prepared = allocated(home)
    assert prepared < 64 * MIB
    print(json.dumps({
        "node": saved["node"], "pillow": pillow_version, "sqlite": sqlite3.sqlite_version,
        "revisions": len(history), "imageBytes": total, "preparedBytes": prepared,
        "snapshotMs": saved["snapshotMs"],
    }), flush=True)
    shutil.rmtree(home / "source")
    shutil.rmtree(home / "live")
    for index in range(3):
        destination = home / f"Recovered {index + 1}"
        start = time.perf_counter()
        shutil.copytree(saved["directory"], destination)
        copied_ms = round(1000 * (time.perf_counter() - start))
        verify_start = time.perf_counter()
        check_with_pillow(destination, history)
        independent_ms = round(1000 * (time.perf_counter() - verify_start))
        metrics = host(RECOVER, {
            "directory": str(destination), "catalogDigest": saved["catalogDigest"],
            "hashes": [row[1] for row in history[REPLACED:]], "revisions": len(history),
        })
        assert allocated(home) < 64 * MIB
        print(json.dumps({
            "run": index + 1, "copyMs": copied_ms, "decoded": len(history),
            "sqliteAndPillowMs": independent_ms, **metrics,
        }), flush=True)
        shutil.rmtree(destination)


if __name__ == "__main__":
    if not __debug__ or shutil.disk_usage("/dev/shm").free < 64 * MIB:
        raise RuntimeError("Use Python without optimization and reserve 64 MiB on /dev/shm")
    with tempfile.TemporaryDirectory(prefix="vitrine-illustrated-", dir="/dev/shm") as tmp:
        main(Path(tmp))
