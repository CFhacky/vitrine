// node --experimental-strip-types scripts/zip64-boundary.mjs
// Check ZIP64 offsets with Python 3 without creating a 4 GiB file. Only
// the archive suffix exists. This does not measure throughput or replace
// scripts/zip64-check.mjs --large or the sparse selective import drill.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { streamZip64 } from "../src/lib/stream-archive.ts";

const files = [1, 2].map((i) => ({
  name: "章/" + i + ".bin",
  blob: new Blob([Buffer.alloc(128, i)]),
}));
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const verify = `
import io, sys, zipfile
prefix, second, directory = map(int, sys.argv[1:4])
class Tail(io.BytesIO):
    def tell(self):
        return prefix + super().tell()
    def seek(self, pos, whence=0):
        return prefix + super().seek(pos - prefix if whence == 0 else pos, whence)
with zipfile.ZipFile(Tail(sys.stdin.buffer.read())) as archive:
    entries = archive.infolist()
    if archive.start_dir != directory or [e.header_offset for e in entries] != [prefix, second]:
        raise ValueError("Wrong ZIP64 offsets")
    for i, entry in enumerate(entries, 1):
        if entry.filename != f"章/{i}.bin" or entry.compress_type != zipfile.ZIP_STORED:
            raise ValueError("Wrong order, name or method")
        if bool(entry.flag_bits & 8) != (sys.argv[4] == "descriptor"):
            raise ValueError("Wrong descriptor flag")
        if archive.read(entry) != bytes([i]) * 128:
            raise ValueError("Wrong payload")
`;

for (const mode of ["descriptor", "java"]) {
  // 0xffffffff is reserved for the ZIP64 extended offset, even when the
  // entry starts exactly at that value. The next page is always above 4 GiB.
  for (const prefix of [0xfffffffe, 0xffffffff, 0x100000000]) {
    const parts = [];
    let length = 0;
    const sink = new WritableStream({
      write(part) {
        length += part.byteLength;
        assert.ok(length < 4096);
        parts.push(part.slice());
      },
    });
    // zip.js accepts a stream's initial size as the count already written.
    await streamZip64(
      files,
      async () => Object.assign(sink, { size: prefix }),
      new AbortController().signal,
      undefined,
      mode,
    );
    const tail = Buffer.concat(parts);
    const local = Buffer.from("504b0304", "hex");
    const second = tail.indexOf(local, 4);
    const directory = tail.indexOf(Buffer.from("504b0102", "hex"));
    assert.ok(tail.subarray(0, 4).equals(local) && second > 0 && directory > second);
    assert.ok(prefix + second > 2 ** 32);
    assert.equal(tail.readUInt32LE(directory + 42), Math.min(prefix, 0xffffffff));
    const end = tail.lastIndexOf(Buffer.from("504b0606", "hex"));
    assert.ok(end > directory);
    assert.equal(tail.readBigUInt64LE(end + 48), BigInt(prefix + directory));
    assert.equal(tail.readUInt32LE(end + 56), 0x07064b50);
    assert.equal(tail.readBigUInt64LE(end + 64), BigInt(prefix + end));
    execFileSync(
      python,
      ["-c", verify, String(prefix), String(prefix + second), String(prefix + directory), mode],
      { input: tail },
    );
    console.log("PASS", mode, {
      first: prefix,
      second: prefix + second,
      directory: prefix + directory,
      storedBytes: length,
    });
  }
}
