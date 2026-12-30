import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { streamZip64 } from "./stream-archive.ts";

const files = ["Ch 1/001.jpg", "Ch 1/002.png", "作品/ComicInfo.xml"].map((name, index) => ({
  name,
  blob: new Blob(["synthetic " + index]),
}));

test("ZIP64 stream ends with a ZIP64 directory and all bytes readable by JSZip", async () => {
  const parts: BlobPart[] = [];
  let closed = false;
  const steps: number[] = [];
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      parts.push(new Uint8Array(chunk));
    },
    close() {
      closed = true;
    },
  });
  await streamZip64(
    files,
    async () => sink,
    new AbortController().signal,
    (n) => steps.push(n),
  );
  assert.equal(closed, true);
  assert.deepEqual(steps, [1, 2, 3]);
  const buf = await new Blob(parts).arrayBuffer();
  assert.ok(Buffer.from(buf).includes(Buffer.from([0x50, 0x4b, 6, 6])));
  const zip = await JSZip.loadAsync(buf, { checkCRC32: true });
  assert.deepEqual(
    Object.keys(zip.files),
    files.map((f) => f.name),
  );
  for (const file of files)
    assert.equal(await zip.file(file.name)?.async("string"), await file.blob.text());
});

test("abort a partial stream without closing the destination", async () => {
  const controller = new AbortController();
  let aborted = false;
  const sink = new WritableStream<Uint8Array>({
    abort() {
      aborted = true;
    },
    close() {
      assert.fail();
    },
  });
  await assert.rejects(
    streamZip64(
      files,
      async () => sink,
      controller.signal,
      () => controller.abort(),
    ),
    { name: "AbortError" },
  );
  assert.equal(aborted, true);
});

test("invalid paths, collisions and pre-cancel never open a file", async () => {
  const open = async (): Promise<never> => assert.fail();
  for (const name of ["../unsafe", "a\\b", "/root", "CH 1/001.JPG", "x".repeat(65536)]) {
    await assert.rejects(
      streamZip64([...files, { name, blob: new Blob() }], open, new AbortController().signal),
      /invalid archive/,
    );
  }
  await assert.rejects(streamZip64(files, open, AbortSignal.abort()), { name: "AbortError" });
});

test("propagate disk errors without reporting a closed file", async () => {
  let closed = false;
  const sink = new WritableStream<Uint8Array>({
    write() {
      throw Error("No space");
    },
    close() {
      closed = true;
    },
  });
  await assert.rejects(
    streamZip64(files, async () => sink, new AbortController().signal),
    /No space/,
  );
  assert.equal(closed, false);
});
