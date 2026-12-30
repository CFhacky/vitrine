import assert from "node:assert/strict";

// Interpose only on the fixture app's storage import. The write itself always
// goes to the real IndexedDB store after the synthetic delay is released.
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
          if (window.pressure && !window.pressure.release) {
            window.pressure.firstBatch = args[0].length;
            return new Promise(resolve => { window.pressure.release = resolve; })
              .then(() => save(...args));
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
      canvas.width = 880;
      canvas.height = 1300;
      const ctx = canvas.getContext("2d");
      const frames = images.map(({ url }, index) => {
        ctx.fillStyle = "rgb(" + (20 + index) + ",65,65)";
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
      });
      const pressure = (window.pressure = { requests: [], reads: 0 });
      window.fetch = async (url, options) => {
        if (new URL(url, location.href).pathname !== "/api/chapter-stream")
          throw new Error("Unexpected fixture request");
        pressure.requests.push(JSON.parse(options.body).urls);
        // One complete frame per reader.read(), with no speculative stream pulls.
        return new Response(
          new ReadableStream(
            {
              pull(controller) {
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
    await page.addScriptTag({ content: bundle });
    await submit(page, row);
    await page.waitForFunction(() => window.pressure.release !== undefined);
    const held = await page.evaluate(async () => {
      const { pages } = await window.vitrine.readRawCabinet();
      const { firstBatch, reads, release } = window.pressure;
      release();
      return { firstBatch, reads, saved: pages.length };
    });
    assert.equal(held.firstBatch, 10);
    assert.equal(held.saved, 0);
    assert.ok(held.reads >= 10 && held.reads <= 14, `Read ${held.reads}/60 frames before release`);
    await page.waitForFunction(() => localStorage.getItem("vitrine-waiting-v1") === "[]");
    const result = await page.evaluate(async () => {
      const { pages } = await window.vitrine.readRawCabinet();
      const { jobs, quarantine } = await window.vitrine.readImportArchive();
      return {
        saved: pages.sort((a, b) => a.order - b.order).map((p) => p.imageUrl),
        jobs: jobs.map((job) => [job.url, job.state, job.missing]),
        quarantine,
        requests: window.pressure.requests,
        reads: window.pressure.reads,
      };
    });
    assert.deepEqual(result.requests, [urls]);
    assert.equal(result.reads, urls.length);
    assert.deepEqual(result.saved, urls);
    assert.deepEqual(result.jobs, [[row.url, "complete", []]]);
    assert.deepEqual(result.quarantine, []);
    assert.deepEqual(errors, []);
    console.log(
      `PASS held first write at ${held.reads}/60 frames, then saved all 60 pages in order.`,
    );
  } finally {
    await page.close();
  }
}
