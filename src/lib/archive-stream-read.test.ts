import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import JSZip from "jszip";
import { archiveFiles } from "./archive-selection.ts";
import { planFolder, prepareFolder } from "./folder-import.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
  "base64",
);

for (const target of ["ComicInfo", "second image"]) {
  for (const fault of ["denied", "short", "stalled"]) {
    test(
      `a ${fault} partial ${target} stream stops selective import and permits retry`,
      { timeout: 30000 },
      async () => {
        const zip = new JSZip();
        zip.file("a.png", png);
        zip.file("b.png", png);
        zip.file("ComicInfo.xml", "<ComicInfo><Series>Lake</Series></ComicInfo>");
        const raw = new Uint8Array(
          await zip.generateAsync({
            type: "uint8array",
            compression: target === "ComicInfo" ? "STORE" : "DEFLATE",
          }),
        );
        const file = new File([raw], "Book.cbz");
        const entries = await archiveFiles(file);
        // Let the ZIP reader finish its asynchronous Blob.slice stream probe
        // before the first payload. Its cold fallback uses arrayBuffer().
        await setImmediate();
        const plan = target === "ComicInfo" ? undefined : await planFolder(entries);
        const stop = new AbortController();
        const progress: number[] = [];
        const slice = file.slice.bind(file);
        let streams = 0;
        let interrupted = false;
        let cancelled = 0;
        // Keep the real directory, local headers, CRC and inflation. Interrupt
        // only the selected payload after its first ten bytes have been read.
        file.slice = (start, end, type) => {
          const part = slice(start, end, type);
          const stream = part.stream.bind(part);
          part.stream = () => {
            if (++streams !== (plan ? 2 : 1)) return stream();
            const prefix = raw.slice(start, end).subarray(0, 10);
            return new ReadableStream<Uint8Array<ArrayBuffer>>({
              start(controller) {
                controller.enqueue(prefix);
              },
              pull(controller) {
                if (interrupted) return;
                interrupted = true;
                if (fault === "short") controller.close();
                else if (fault === "denied")
                  controller.error(new DOMException("file:///private/folio", "NotReadableError"));
                else void setImmediate().then(() => stop.abort());
              },
              cancel() {
                cancelled++;
              },
            });
          };
          return part;
        };
        const attempt = plan
          ? prepareFolder(plan, stop.signal, (n) => progress.push(n))
          : planFolder(entries, undefined, stop.signal);
        const expected =
          fault === "stalled"
            ? { name: "AbortError" }
            : {
                message:
                  fault === "short"
                    ? "Invalid CRC32"
                    : "Could not read the selected file. Check access and select it again.",
              };
        await assert.rejects(attempt, expected);
        await setImmediate();
        assert.ok(interrupted);
        assert.equal(cancelled, fault === "stalled" ? 1 : 0);
        assert.deepEqual(progress, plan ? [1] : []);
        file.slice = slice;
        const [book] = await prepareFolder(await planFolder(entries));
        assert.equal(book.title, "Lake");
        assert.equal(book.pages.length, 2);
        for (const page of book.pages)
          assert.deepEqual(Buffer.from(await page.blob.arrayBuffer()), png);
      },
    );
  }
}

test(
  "a delayed ComicInfo header failure cannot block retry or replace cancellation",
  { timeout: 30000 },
  async () => {
    const zip = new JSZip();
    zip.file("a.png", png);
    zip.file("ComicInfo.xml", "<ComicInfo><Series>Lake</Series></ComicInfo>");
    const file = new File([await zip.generateAsync({ type: "blob" })], "Book.cbz");
    const entries = await archiveFiles(file);
    const slice = file.slice.bind(file);
    const stop = new AbortController();
    // ZIP local headers use random-access reads, independent of payload streams.
    // Simulate a detached file that only reports the read failure after retry.
    let fail!: (error: Error) => void;
    file.slice = (...args) => {
      const part = slice(...args);
      part.arrayBuffer = () =>
        new Promise<ArrayBuffer>((_, reject) => {
          fail = reject;
          queueMicrotask(() => stop.abort());
        });
      return part;
    };
    await assert.rejects(planFolder(entries, undefined, stop.signal), { name: "AbortError" });
    file.slice = slice;
    const retry = await planFolder(entries);
    fail(new DOMException("file:///private/folio", "NotReadableError"));
    await setImmediate();
    assert.equal(retry.series[0].title, "Lake");
    const [book] = await prepareFolder(retry);
    assert.deepEqual(Buffer.from(await book.pages[0].blob.arrayBuffer()), png);
  },
);
