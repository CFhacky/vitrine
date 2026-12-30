import assert from "node:assert/strict";

// Interpose only on the fixture app's storage import. All writes except
// an explicitly injected refusal still go to the real IndexedDB store.
export const pressureProbe = {
  name: "queue-write-pressure",
  enforce: "pre",
  resolveId(id, importer) {
    if (importer?.endsWith("/components/cabinet/app.tsx") && id.endsWith("/lib/cabinet-store"))
      return "\0pressure-store";
  },
  load(id) {
    if (id === "\0pressure-store")
      return `
        export * from "@/lib/cabinet-store";
        import { addPiecesBatch as save } from "@/lib/cabinet-store";
        export function addPiecesBatch(...args) {
          const p = window.pressure;
          if (p && ++p.writes === (p.failBatch || 1)) {
            p.batchSize = args[0].length;
            return new Promise((resolve, reject) => {
              p.release = () => {
                if (p.failBatch === 1) reject(new DOMException("Storage full", "QuotaExceededError"));
                else if (p.failBatch === 2) reject(new Error("Transaction aborted"));
                else resolve();
              };
            }).then(() => save(...args));
          }
          return save(...args);
        }
      `;
  },
};

export async function queuePressure(browser, bundle, row, submit) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(15000);
  const origin = "https://vitrine.test/";
  try {
    await page.route("**/*", (route) =>
      route.request().url() === origin
        ? route.fulfill({ body: '<!doctype html><div id="root"></div>', contentType: "text/html" })
        : route.abort(),
    );
    await page.goto(origin);
    const urls = await page.evaluate((chapter) => {
      const images = Array.from({ length: 60 }, (_, i) => ({
        url: chapter + "page-" + (i + 1) + ".png",
        alt: "Page " + (i + 1),
        kind: "page",
      }));
      window.inventory = { [chapter]: images };
      window.discover = async () => [chapter];
      const canvas = document.createElement("canvas");
      canvas.width = 88;
      canvas.height = 130;
      const ctx = canvas.getContext("2d");
      const makeFrame = (url, index) => {
        ctx.fillStyle = "rgb(" + (20 + images.findIndex((image) => image.url === url)) + ",65,65)";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const bytes = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]), (c) =>
          c.charCodeAt(0),
        );
        const header = new TextEncoder().encode(
          JSON.stringify({ index, url, mime: "image/png", byteLength: bytes.length }),
        );
        const frame = new Uint8Array(4 + header.length + bytes.length);
        new DataView(frame.buffer).setUint32(0, header.length);
        frame.set(header, 4);
        frame.set(bytes, 4 + header.length);
        return frame;
      };
      window.fetch = async (url, options) => {
        if (new URL(url, location.href).pathname !== "/api/chapter-stream")
          throw new Error("Unexpected fixture request");
        const pressure = window.pressure;
        const { urls } = JSON.parse(options.body);
        pressure.requests.push(urls);
        const frames = urls.map(makeFrame);
        // One complete frame per reader.read(), with no speculative stream pulls.
        return new Response(
          new ReadableStream(
            {
              cancel() {
                pressure.cancellations++;
              },
              pull(controller) {
                // Refuse the first write while the next frame never arrives.
                // The error must interrupt even a pending reader.read().
                if (pressure.failBatch === 1 && pressure.reads === 10) return new Promise(() => {});
                if (pressure.reads === frames.length) controller.close();
                else controller.enqueue(frames[pressure.reads++]);
              },
            },
            { highWaterMark: 0 },
          ),
        );
      };
      return images.map(({ url }) => url);
    }, row.url);
    await page.route(origin + "fixture.js", (route) =>
      route.fulfill({ contentType: "text/javascript", body: bundle }),
    );
    await page.addScriptTag({ url: origin + "fixture.js" });
    let needed = urls;
    for (const failBatch of [1, 2, 0]) {
      await page.evaluate((failBatch) => {
        window.pressure = { requests: [], reads: 0, failBatch, writes: 0, cancellations: 0 };
      }, failBatch);
      if (failBatch === 1) await submit(page, row);
      else await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.waitForFunction(() => window.pressure.release !== undefined);
      const held = await page.evaluate(async () => {
        const { pages } = await window.vitrine.readRawCabinet();
        const { batchSize, reads, release } = window.pressure;
        release();
        return { batchSize, reads, saved: pages.length };
      });
      assert.equal(held.batchSize, 10);
      assert.equal(held.saved, failBatch === 1 ? 0 : 10);
      const beforeBatch = failBatch === 2 ? 10 : 0;
      assert.ok(
        held.reads >= beforeBatch + 10 && held.reads <= beforeBatch + 14,
        `Read ${held.reads}/${needed.length} frames before release`,
      );
      await page.waitForFunction(() => localStorage.getItem("vitrine-waiting-v1") === "[]");
      await page.locator('#vt-import [aria-live="polite"][aria-busy=false]').waitFor();
      const result = await page.evaluate(async () => {
        const { pages } = await window.vitrine.readRawCabinet();
        const { jobs, quarantine } = await window.vitrine.readImportArchive();
        return {
          saved: pages.sort((a, b) => a.order - b.order).map((p) => p.imageUrl),
          jobs: jobs.map((job) => [job.url, job.state, job.missing, job.expected]),
          quarantine,
          requests: window.pressure.requests,
          reads: window.pressure.reads,
          writes: window.pressure.writes,
          cancellations: window.pressure.cancellations,
        };
      });
      assert.deepEqual(result.requests, [needed]);
      assert.deepEqual(result.quarantine, []);
      assert.deepEqual(errors, []);
      if (failBatch) {
        if (failBatch === 1) assert.equal(held.reads, 10);
        assert.equal(result.writes, failBatch);
        assert.equal(result.reads, held.reads);
        assert.equal(result.cancellations, 1);
        assert.equal(result.saved.length, held.saved);
        // Edge probes can commit pages out of arrival order.
        const missing = urls.filter((url) => !result.saved.includes(url));
        assert.equal(missing.length, urls.length - held.saved);
        assert.deepEqual(result.jobs, [[row.url, "incomplete", missing, urls]]);
        console.log(
          `PASS refused write ${failBatch} cancelled the stream at ${held.reads}/60 with ${held.saved} saved and ${missing.length} missing.`,
        );
        needed = missing;
        continue;
      }
      assert.equal(result.reads, needed.length);
      assert.equal(result.cancellations, 0);
      assert.deepEqual(result.saved, urls);
      assert.deepEqual(result.jobs, [[row.url, "complete", [], urls]]);
      console.log(
        `PASS retry held first write at ${held.reads}/${needed.length} missing frames, then confirmed all 60 pages in order.`,
      );
    }
  } finally {
    await page.close();
  }
}
