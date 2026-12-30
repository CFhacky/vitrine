import assert from "node:assert/strict";
import { once } from "node:events";

// Only the loopback server supplies bytes. Reject the chapter endpoint
// twice to force single-image requests, first stalled and then unavailable.
export function fallbackProbe(bytes) {
  let phase = "stream";
  const images = [];
  const held = [];
  const pending = Promise.withResolvers();
  return {
    get rejectStream() {
      return phase !== "stream";
    },
    image(request, response) {
      const url = new URL(request.url, "http://127.0.0.1").searchParams.get("url");
      images.push(url);
      if (phase !== "stall" || !bytes.has(url)) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "private-123/secret.jpg unavailable" }));
        return;
      }
      response.writeHead(200, { "Content-Type": "image/png" });
      response.write(bytes.get(url).subarray(0, 400));
      held.push(response);
      if (held.length === 4) pending.resolve();
    },
    async check(owner, source, gaps, verifyPartial) {
      const retry = () => owner.getByRole("button", { name: "Retry", exact: true }).press("Enter");
      const live = owner.locator('#vt-import [aria-live="polite"][aria-busy=false]');
      const stop = async () => {
        await owner.getByRole("button", { name: "Stop", exact: true }).press("Enter");
        await live.filter({ hasText: "Import stopped" }).and(owner.locator(":focus")).waitFor();
        await verifyPartial();
      };

      await owner.evaluate((url) => {
        window.stallChapter = url;
      }, source);
      await retry();
      await owner.waitForFunction(() => window.waitingForChapter);
      await stop();
      assert.equal(await owner.evaluate(() => window.chapterCancelled), true);
      await owner.evaluate(() => {
        window.stallChapter = null;
      });

      phase = "stall";
      await retry();
      const timeout = AbortSignal.timeout(12000);
      await Promise.race([
        pending.promise,
        once(timeout, "abort").then(() => {
          throw Error("Missing fallback requests");
        }),
      ]);
      await Promise.all([
        ...held.map((response) => once(response, "close", { signal: timeout })),
        stop(),
      ]);
      assert.ok(held.every((response) => !response.writableEnded));
      assert.deepEqual(images.splice(0).sort(), gaps.slice().sort());

      phase = "missing";
      await retry();
      await live.filter({ hasText: "Import incomplete" }).waitFor();
      assert.doesNotMatch(await owner.locator("body").innerText(), /Stopping|private-123/);
      assert.deepEqual(images.splice(0).sort(), gaps.slice().sort());
      await verifyPartial();
      phase = "stream";
      console.log(
        "PASS Stop on discovery retry and four partial fallback responses. Four 404s preserved the gaps and hid error details.",
      );
    },
  };
}
