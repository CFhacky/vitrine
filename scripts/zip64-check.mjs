// Standalone scale test. Needs Python 3 and 6 GiB free for the large case.
// node --experimental-strip-types scripts/zip64-check.mjs [--large] [--java]
// --java preflights CRCs for Java ZipInputStream. This doubles input reads.
// Only the new, private fixture directory receives output, even on failure.
import assert from "node:assert/strict";
import { mkdtemp, rm, statfs, stat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { streamZip64 } from "../src/lib/stream-archive.ts";

const flags = process.argv.slice(2);
if (flags.some((arg) => arg !== "--java" && arg !== "--large"))
  throw Error("Use --large or --java. This scale check only generates synthetic files.");
const large = flags.includes("--large");
const mode = flags.includes("--java") ? "java" : "descriptor";
const dir = await mkdtemp(join(tmpdir(), "vitrine-zip64-"));
try {
  const { bsize, bavail } = await statfs(dir);
  if (large && bsize * bavail < 6 * 1024 ** 3) throw Error("Need 6 GiB free in temporary storage.");
  const path = join(dir, "test.zip");
  const data = Buffer.alloc(4 * 1024 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 17 + (i % 101)) & 255;
  const digest = createHash("sha256").update(data).digest("hex");
  const blob = new Blob([data]);
  const files = Array.from({ length: large ? 1025 : 4 }, (_, i) => ({
    name: "pages/" + i + ".bin",
    blob,
  }));
  let peak = process.memoryUsage.rss();
  const started = performance.now();
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 25);
  try {
    await streamZip64(
      files,
      async () => Writable.toWeb(createWriteStream(path, { flags: "wx" })),
      new AbortController().signal,
      undefined,
      mode,
    );
  } finally {
    clearInterval(timer);
  }
  const elapsed = Math.round(performance.now() - started);
  const { size } = await stat(path);
  if (large) assert.ok(size > 2 ** 32);
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-c",
      `
import sys, hashlib, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    entries=z.infolist()
    if len(entries)!=int(sys.argv[2]): raise ValueError("wrong count")
    for n, f in enumerate(entries):
        if f.filename!=f"pages/{n}.bin" or f.file_size!=4194304: raise ValueError(f.filename)
        if f.compress_type!=zipfile.ZIP_STORED or bool(f.flag_bits & 8)!=(sys.argv[4]=="descriptor"):
            raise ValueError("unexpected descriptor or compression mode")
        if hashlib.sha256(z.read(f)).hexdigest()!=sys.argv[3]: raise ValueError("different bytes")
    if len(entries)>1024 and entries[-1].header_offset<=2**32: raise ValueError("offset did not cross 4 GiB")
`,
      path,
      String(files.length),
      digest,
      mode,
    ],
    { stdio: "inherit" },
  );
  console.log("PASS Python zipfile read every entry and checked CRC and SHA-256.", {
    mode,
    entries: files.length,
    size,
    writeMs: elapsed,
    sampledWriterRssMiB: Math.round(peak / 1024 ** 2),
  });
} finally {
  await rm(dir, { force: true, recursive: true });
}
