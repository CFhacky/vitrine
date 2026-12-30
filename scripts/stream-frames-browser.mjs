// VITRINE_BROWSER=webkit node scripts/stream-frames-browser.mjs [--stress]
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const entry = fileURLToPath(new URL("../src/lib/stream-frames.ts", import.meta.url));
const bundle = await build({
  configFile: false,
  logLevel: "error",
  build: { write: false, lib: { entry, name: "chapterFrames", formats: ["iife"] } },
});
const browser = await launchFixtureBrowser();
try {
  const page = await browser.newPage({ offline: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
  await page.addScriptTag({ content: output[0].code });
  const report = await page.evaluate(
    async (step) => {
      const { readImageFrames, encodeImageFrame } = window.chapterFrames;
      const max = 12 * 1024 * 1024;
      const header = {
        index: 83,
        url: "https://fixture.test/海.png",
        mime: "image/png",
        byteLength: max,
      };
      const body = Uint8Array.from({ length: step }, (_, i) => i % 251);
      let remaining = max,
        count = 0;
      const stream = new ReadableStream({
        start(c) {
          // Split even the UTF-8 code points and four-byte prefix.
          for (const byte of encodeImageFrame(header)) c.enqueue(Uint8Array.of(byte));
        },
        pull(c) {
          if (!remaining) return c.close();
          const length = Math.min(step, remaining);
          c.enqueue(body.subarray(0, length));
          remaining -= length;
        },
      });
      for await (const frame of readImageFrames(stream)) {
        if (
          frame.header.index !== header.index ||
          frame.header.url !== header.url ||
          frame.bytes.length !== max
        )
          throw Error("Wrong frame identity or length");
        for (let i = 0; i < max; i++)
          if (frame.bytes[i] !== body[i % step]) throw Error("Wrong body byte");
        count++;
      }
      if (stream.locked || count !== 1) throw Error("Expected one complete frame");

      async function checkStop(mode) {
        let cancelled = 0,
          pulls = 0;
        const stop = new AbortController();
        const byteLength = mode === "invalid" ? max + 1 : 2;
        const bytes = mode === "return" ? Uint8Array.of(1, 2) : Uint8Array.of(1);
        let deadline;
        const pending = new ReadableStream(
          {
            start(c) {
              c.enqueue(encodeImageFrame({ ...header, byteLength }, bytes));
              deadline = setTimeout(() => c.error(Error("Stalled frame read")), 4000);
            },
            pull() {
              pulls++;
              if (mode === "abort") setTimeout(() => stop.abort(), 0);
            },
            cancel() {
              cancelled++;
            },
          },
          { highWaterMark: 0 },
        );
        let result;
        try {
          for await (const frame of readImageFrames(pending, stop.signal)) {
            result = frame.bytes.length;
            break;
          }
        } catch (error) {
          result = error.name;
        } finally {
          clearTimeout(deadline);
        }
        const expected = mode === "abort" ? "AbortError" : mode === "invalid" ? "Error" : 2;
        if (
          result !== expected ||
          cancelled !== 1 ||
          pending.locked ||
          pulls !== (mode === "abort" ? 1 : 0)
        )
          throw Error("Failed stream cancellation for " + mode);
      }
      for (const mode of ["invalid", "abort", "return"]) await checkStop(mode);
      return { step, bytes: max, stops: 3 };
    },
    process.argv.includes("--stress") ? 513 : 65536,
  );
  assert.deepEqual(errors, []);
  console.log("PASS chapter frames", JSON.stringify(report));
} finally {
  await browser.close();
}
