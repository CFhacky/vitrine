// Optional local compatibility study, using a Java 17+ source launcher:
// node --experimental-strip-types scripts/zip-stream-study.mjs
// Outputs are synthetic. Candidate writers are deliberately fixture-only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZipWriter, BlobReader } from "@zip.js/zip.js/lib/zip-core-custom.js";
import crc32 from "jszip/lib/crc32.js";
import JSZip from "jszip";
import { streamZip64 } from "../src/lib/stream-archive.ts";
import { zipStored } from "../src/lib/export-set.ts";

const step = 64 * 1024;
const size = 3 * step + 119;
const rows = [1, 2, 3].map((i) => ({
  name: "Café-墨/00" + i + ".bin",
  bytes: Buffer.alloc(size, i),
}));

async function exercise(mode, interrupt, changed = false) {
  const stop = new AbortController();
  const { signal } = stop;
  let preflight = 0,
    streamed = 0,
    firstWrite,
    closed = false,
    aborted = false;
  const chunks = [];
  const sink = new WritableStream({
    write(bytes) {
      firstWrite ??= streamed;
      chunks.push(bytes.slice());
      if (interrupt === "output" && chunks.length === 2) stop.abort();
    },
    abort() {
      aborted = true;
    },
    close() {
      closed = true;
    },
  });
  class Probe extends Blob {
    stream() {
      return super.stream().pipeThrough(
        new TransformStream({
          transform(bytes, controller) {
            // Simulate a file-backed source becoming different after preflight.
            if (changed && !streamed) {
              bytes = bytes.slice();
              bytes[0] ^= 1;
            }
            streamed += bytes.byteLength;
            controller.enqueue(bytes);
          },
        }),
      );
    }
  }
  const files = rows.map(({ name, bytes }) => ({ name, blob: new Probe([bytes]) }));
  async function write() {
    if (mode === "descriptor") return streamZip64(files, async () => sink, signal);
    const writer = new ZipWriter(sink, {
      level: 0,
      zip64: true,
      bufferedWrite: false,
      useWebWorkers: false,
      preventClose: true,
    });
    try {
      for (const { name, blob } of files) {
        const options = { signal, dataDescriptor: false };
        if (mode === "preflight") {
          let crc = 0;
          for (let start = 0; start < blob.size; start += step) {
            signal.throwIfAborted();
            const bytes = new Uint8Array(await blob.slice(start, start + step).arrayBuffer());
            assert.equal(bytes.length, Math.min(step, blob.size - start));
            crc = crc32(bytes, crc);
            preflight += bytes.length;
            if (interrupt === "preflight") stop.abort();
          }
          Object.assign(options, {
            passThrough: true,
            compressionMethod: 0,
            uncompressedSize: blob.size,
            crc32: crc >>> 0,
          });
        }
        signal.throwIfAborted();
        await writer.add(name, new BlobReader(blob), options);
        signal.throwIfAborted();
      }
      await writer.close();
      signal.throwIfAborted();
      await sink.close();
    } catch (error) {
      await sink.abort(error);
      throw error;
    }
  }
  if (interrupt) {
    await assert.rejects(write(), { name: "AbortError" });
    assert.ok(aborted && !closed);
    if (interrupt === "preflight") {
      assert.equal(preflight, step);
      assert.equal(chunks.length, 0);
    }
    console.log("PASS cancelled", mode, interrupt, { preflight, streamed });
    return;
  }
  await write();
  assert.ok(closed && !aborted);
  assert.equal(firstWrite, mode === "buffered" ? size : 0);
  assert.equal(streamed, size * rows.length);
  assert.equal(preflight, mode === "preflight" ? size * rows.length : 0);
  const data = Buffer.concat(chunks);
  assert.equal(Boolean(data.readUInt16LE(6) & 8), mode === "descriptor");
  assert.equal(data.readUInt16LE(8), 0);
  assert.ok(data.includes(Buffer.from("504b0606", "hex")));
  if (changed) {
    await assert.rejects(JSZip.loadAsync(data, { checkCRC32: true }), /CRC32 mismatch/);
    console.log(
      "LIMIT preflight accepted a changed second read. Independent CRC check rejected the output.",
    );
    return;
  }
  await JSZip.loadAsync(data, { checkCRC32: true });
  console.log("PASS", mode, { preflight, streamed, firstWrite, bytes: data.length });
  return data;
}

const root = await mkdtemp(join(tmpdir(), "vitrine-stream-"));
try {
  for (const mode of ["descriptor", "buffered", "preflight"]) {
    await writeFile(join(root, mode + ".zip"), await exercise(mode));
    await exercise(mode, "output");
  }
  await exercise("preflight", "preflight");
  await exercise("preflight", undefined, true);
  const classic = await zipStored(
    rows.map(({ name, bytes }) => ({ name, blob: new Blob([bytes]) })),
  );
  await writeFile(join(root, "classic.zip"), new Uint8Array(await classic.arrayBuffer()));
  const wanted = rows.map(
    ({ name, bytes }) => name + " " + createHash("sha256").update(bytes).digest("hex"),
  );
  await writeFile(
    join(root, "Readers.java"),
    `
import java.util.*;
import java.util.zip.*;
import java.io.*;
import java.security.*;
class Readers {
  static String read(String name, InputStream in) throws Exception {
    var sha = MessageDigest.getInstance("SHA-256");
    in.transferTo(new DigestOutputStream(OutputStream.nullOutputStream(), sha));
    return name + " " + HexFormat.of().formatHex(sha.digest());
  }
  public static void main(String[] args) throws Exception {
    var expected = Arrays.asList(args);
    for(String mode : List.of("descriptor","buffered","preflight","classic")) {
      var file = mode+".zip";
      var got = new ArrayList<String>();
      try(var zip = new ZipFile(file)) {
        for(var entry:Collections.list(zip.entries())) got.add(read(entry.getName(),zip.getInputStream(entry)));
      }
      if(!got.equals(expected)) throw new AssertionError(mode+" ZipFile");
      got.clear();
      try(var zip = new ZipInputStream(new FileInputStream(file))) {
        for(var e=zip.getNextEntry();e!=null;e=zip.getNextEntry()) got.add(read(e.getName(),zip));
      } catch(ZipException e) {
        if(!mode.equals("descriptor") || !e.getMessage().contains("DEFLATED entries")) throw e;
        System.out.println("LIMIT "+mode+" ZipFile passed, ZipInputStream: "+e.getMessage());
        continue;
      }
      if(!got.equals(expected))throw new AssertionError(mode+" ZipInputStream");
      System.out.println("PASS "+mode+" ZipFile and ZipInputStream names, order and SHA-256.");
    }
  }
}`,
  );
  execFileSync("java", ["-Xmx96m", "-XX:ActiveProcessorCount=1", "Readers.java", ...wanted], {
    cwd: root,
    stdio: "inherit",
  });
} finally {
  await rm(root, { recursive: true, force: true });
}
