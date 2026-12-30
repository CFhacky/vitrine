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

test("lazy archive preparation waits for the file, respects backpressure and restarts after cancellation", async () => {
  const log: string[] = [];
  const source = {
    length: files.length,
    async *produce() {
      try {
        for (const file of files) {
          log.push(file.name);
          yield file;
        }
      } finally {
        log.push("returned");
      }
    },
  };
  const controller = new AbortController();
  await assert.rejects(
    streamZip64(
      source,
      async () => {
        log.push("open");
        return new WritableStream({
          abort() {
            log.push("abort");
          },
        });
      },
      controller.signal,
      () => controller.abort(),
    ),
    { name: "AbortError" },
  );
  assert.deepEqual(log, ["open", files[0].name, "returned", "abort"]);
  log.length = 0;
  await streamZip64(
    source,
    async () => new WritableStream(),
    new AbortController().signal,
    (done, total) => log.push(done + "/" + total),
  );
  assert.deepEqual(log, [
    files[0].name,
    "1/3",
    files[1].name,
    "2/3",
    files[2].name,
    "3/3",
    "returned",
  ]);
});

test("late duplicate paths, inventory changes and rendering failures abort a lazy destination", async () => {
  for (const phase of ["too few", "too many", "duplicate", "render"]) {
    let aborted = false;
    const source = {
      length: 2,
      async *produce() {
        yield files[0];
        if (phase === "too few") return;
        if (phase === "render") throw Error("Cannot render");
        yield phase === "duplicate" ? files[0] : files[1];
        if (phase === "too many") yield files[2];
      },
    };
    await assert.rejects(
      streamZip64(
        source,
        async () =>
          new WritableStream({
            close() {
              assert.fail();
            },
            abort() {
              aborted = true;
            },
          }),
        new AbortController().signal,
      ),
    );
    assert.equal(aborted, true);
  }
});

test("Stop releases a pending ZIP64 open, entry or directory, but never interrupts the final commit", async () => {
  for (const stage of ["open", "entry", "directory", "close"]) {
    const controller = new AbortController();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    async function stall() {
      events.push(stage);
      controller.abort();
      if (stage === "close") setTimeout(release, 0);
      await gate;
    }
    const sink = new WritableStream<Uint8Array>({
      async write(bytes) {
        if ((stage === "entry" && !events.length) ||
            (stage === "directory" && bytes[2] === 1 && bytes[3] === 2)) await stall();
      },
      abort() { events.push("abort"); },
      async close() {
        if (stage === "close") await stall();
        events.push("committed");
      },
    });
    const result = streamZip64(
      files.slice(0, 1),
      async () => {
        if (stage === "open") await stall();
        return sink;
      },
      controller.signal,
      () => events.push("progress"),
    );
    if (stage === "close") {
      await result;
      assert.deepEqual(events, ["progress", "close", "committed"]);
    } else {
      await assert.rejects(result, { name: "AbortError" });
      assert.equal(sink.locked, false);
      const expected = stage === "directory" ? ["progress", stage] : [stage];
      assert.deepEqual(events, expected);
      release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(events, [...expected, "abort"]);
    }
  }
});

test("Stop releases a blocked Studio render and ignores its late result", async () => {
  const controller = new AbortController();
  let release!: () => void;
  let cleanup!: () => void;
  const render = new Promise<void>(resolve => { release = resolve; });
  const cleaned = new Promise<void>(resolve => { cleanup = resolve; });
  const log: string[] = [];
  const plan = {
    length: 1,
    async *produce() {
      try {
        controller.abort();
        await render;
        yield files[0];
      } finally {
        cleanup();
      }
    },
  };
  try {
    await assert.rejects(streamZip64(plan, async () => new WritableStream({
      write() { log.push("write"); },
      close() { log.push("close"); },
      abort() { log.push("abort"); },
    }), controller.signal, () => log.push("progress")), { name: "AbortError" });
    assert.deepEqual(log, ["abort"]);
  } finally {
    release();
  }
  await cleaned;
  assert.deepEqual(log, ["abort"]);
});

test("ZIP64 rejects a shortened or extended input stream before reporting the entry or committing", async () => {
  for (const actual of ["short", "longer than declared"]) {
    const blob = new Blob(["original"]);
    Object.defineProperty(blob, "stream", { value: () => new Blob([actual]).stream() });
    const events: string[] = [];
    const sink = new WritableStream<Uint8Array>({
      close() { events.push("close"); },
      abort() { events.push("abort"); },
    });
    await assert.rejects(
      streamZip64([{ name: "page", blob }], async () => sink, new AbortController().signal,
        () => events.push("progress")),
      /size changed/,
    );
    assert.deepEqual(events, ["abort"]);
  }
});
