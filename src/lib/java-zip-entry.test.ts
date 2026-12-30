import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import JSZip from "jszip";
import { streamZip64 } from "./stream-archive.ts";

const files = [
  { name: "章/1.png", blob: new Blob([new Uint8Array(65539).fill(37)]) },
  { name: "章/empty", blob: new Blob() },
];

test("only Java mode preflights STORED headers, retaining empty entries and Unicode names", async () => {
  for (const mode of [undefined, "java"] as const) {
    const chunks: Uint8Array[] = [];
    const done: number[] = [];
    await streamZip64(
      files,
      async () =>
        new WritableStream({
          write: (part) => {
            chunks.push(part.slice());
          },
        }),
      new AbortController().signal,
      (n) => done.push(n),
      mode,
    );
    assert.deepEqual(done, [1, 2]);
    const output = Buffer.concat(chunks);
    assert.equal(output.readUInt16LE(8), 0);
    assert.equal(Boolean(output.readUInt16LE(6) & 8), !mode);
    const zip = await JSZip.loadAsync(output, { checkCRC32: true });
    assert.deepEqual(
      Object.keys(zip.files),
      files.map(({ name }) => name),
    );
    for (const { name, blob } of files) {
      assert.deepEqual(await zip.file(name)?.async("arraybuffer"), await blob.arrayBuffer());
    }
  }
});

test("a changed stream aborts the staged archive before progress and preserves the previous file", async () => {
  class Changed extends Blob {
    override stream() {
      return new Blob(["after!"]).stream();
    }
  }
  const old = new Blob(["previous"]);
  let published = old;
  let aborted = false;
  const parts: BlobPart[] = [];
  const staged = new WritableStream<Uint8Array>({
    write(part) {
      parts.push(new Uint8Array(part));
    },
    close() {
      published = new Blob(parts);
    },
    abort() {
      aborted = true;
    },
  });
  await assert.rejects(
    streamZip64(
      [{ name: "page.png", blob: new Changed(["before"]) }],
      async () => staged,
      new AbortController().signal,
      () => assert.fail("stale progress"),
      "java",
    ),
    /changed after preflight/,
  );
  assert.ok(parts.length && aborted);
  assert.equal(published, old);
});

test("the CLI exclusive stream cannot replace a previous archive", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-zip-existing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "test.zip");
  await writeFile(path, "previous");
  await assert.rejects(
    streamZip64(
      files,
      async () => Writable.toWeb(createWriteStream(path, { flags: "wx" })),
      new AbortController().signal,
      undefined,
      "java",
    ),
    { code: "EEXIST" },
  );
  assert.equal(await readFile(path, "utf8"), "previous");
});
