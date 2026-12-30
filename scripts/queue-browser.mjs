// One isolated origin. Only discovery and image downloads are mocked.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { partialChapterRestart } from "./queue-restart.mjs";

const origin = "https://vitrine.test/";
const entry = fileURLToPath(new URL("queue-fixture.tsx", import.meta.url)).replaceAll("\\", "/");
const [{ output }] = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  plugins: [
    react(),
    {
      name: "queue-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("/lib/gather.functions")) return "\0discovery";
      },
      load(id) {
        if (id === "\0discovery")
          return `
          export async function gatherPage({ data: { url } }) {
            const follow = await window.discover(url);
            if (!follow) {
              window.stalls = (window.stalls || 0) + 1;
              return new Promise(() => {});
            }
            return {
              pageUrl: url, host: "example.org", siteName: "Test", credit: "",
              title: "Ash Chapter " + url.split("-").pop().replace("/", ""),
              images: window.inventory?.[url] ?? [{ url: url + "page.png", alt: "Page 1", kind: "page" }],
              follow,
            };
          }
        `;
      },
    },
  ],
  build: {
    write: false,
    lib: { entry, name: "vitrine", formats: ["iife"] },
    rollupOptions: { output: { exports: "named" } },
  },
});

async function submit(tab, row) {
  await tab.locator("#page-url").fill(row.url);
  await tab.locator("#from-chapter").fill(row.from);
  await tab.locator("#to-chapter").fill(row.to);
  await tab.locator("#vt-import form button[type=submit]").click();
}

const chapter = (n) => "https://example.org/comic/ash-chapter-" + n + "/";
const job = (from, to = from) => ({ url: chapter(from), from: String(from), to: String(to) });
const active = job(1, 2);
const next = job(4, 5);
const removed = job(6);
const promoted = job(8);
const tail = job(9);
const discoveries = [];
const downloads = [];
const errors = [];
// --queue-focus exercises only the portable two-tab keyboard cases.
const focusOnly = process.argv.includes("--queue-focus");
const browser = await launchFixtureBrowser();
const gate = Promise.withResolvers();
async function run() {
  const context = await browser.newContext();
  context.setDefaultTimeout(12000);
  context.on("page", (page) => page.on("pageerror", (err) => errors.push(err.message)));
  let stalled = true;
  await context.exposeFunction("discover", (url) => {
    discoveries.push(url);
    return stalled ? null : Array.from({ length: 9 }, (_, i) => chapter(i + 1));
  });
  await context.route("**/*", (route) =>
    route.request().url() === origin
      ? route.fulfill({ body: '<!doctype html><div id="root"></div>', contentType: "text/html" })
      : route.abort(),
  );
  async function open(seed) {
    const tab = await context.newPage();
    await tab.goto(origin);
    if (seed)
      await tab.evaluate(
        (items) => localStorage.setItem("vitrine-waiting-v1", JSON.stringify(items)),
        seed,
      );
    await tab.addScriptTag({ content: output.find((item) => item.type === "chunk").code });
    await tab.locator("#page-url").waitFor();
    return tab;
  }
  const rows = (tab) => tab.evaluate(() => JSON.parse(localStorage.getItem("vitrine-waiting-v1")));
  async function waitForRow(tab, row) {
    await tab.waitForFunction(
      (url) =>
        JSON.parse(localStorage.getItem("vitrine-waiting-v1") || "[]").some(
          (item) => item.url === url,
        ),
      row.url,
    );
  }
  const otherRange = { ...next, from: "7", to: "8" };
  const peer = await open([next, otherRange]);
  const rival = await open();
  const queue = (tab) => tab.getByRole("region", { name: "Waiting imports" });
  const assertFocus = async (target) => {
    await target.waitFor();
    assert(await target.evaluate((el) => el === document.activeElement), String(target));
  };
  // The URL alone does not distinguish these requests. Promote the second
  // range, then let the other tab remove the exact row that has focus.
  const move = queue(peer).getByRole("button", { name: /^Move first, item 2,/ });
  assert.equal(
    await move.evaluate(
      (el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent,
    ),
    "7 to 8",
  );
  await move.press("Enter");
  const firstRange = (tab) => queue(tab).getByRole("group", { name: /Item 1 of 2.*7 to 8/ });
  await assertFocus(firstRange(peer));
  assert.deepEqual(await rows(peer), [otherRange, next]);
  await peer.keyboard.press("Tab");
  await assertFocus(firstRange(peer).getByRole("button", { name: /^Remove/ }));
  await firstRange(rival)
    .getByRole("button", { name: /^Remove/ })
    .press("Enter");
  const remaining = (tab) => queue(tab).getByRole("group", { name: /Item 1 of 1.*4 to 5/ });
  await assertFocus(remaining(peer));
  await peer.keyboard.press("Enter");
  assert.deepEqual(await rows(peer), [next]);
  await remaining(rival)
    .getByRole("button", { name: /^Remove/ })
    .press("Enter");
  await assertFocus(peer.getByRole("status").filter({ hasText: "No waiting imports." }));
  assert.deepEqual(await rows(peer), []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS same-address range promotion, peer removal, non-destructive focus and empty queue announcement.",
  );
  if (focusOnly) return;
  const owner = await open();
  const resume = (tab) => tab.getByRole("button", { name: "Resume queue", exact: true });
  await submit(owner, active);
  await owner.waitForFunction(() => window.stalls === 1);
  await owner.getByRole("button", { name: "Stop", exact: true }).click();
  await resume(owner).waitFor();
  assert.deepEqual(await rows(owner), [active]);
  assert.deepEqual(discoveries.splice(0), [active.url]);
  await resume(owner).click();
  await owner.waitForFunction(() => window.stalls === 2);
  console.log("PASS Stop interrupts stalled discovery, retains its range and releases ownership.");
  await submit(peer, next);
  await waitForRow(peer, next);
  assert.deepEqual(await rows(peer), [active, next], "A second tab overwrote the active range");
  const rejectRestore = (reason) =>
    assert.rejects(
      peer.evaluate(() =>
        window.vitrine.restoreCabinetCopy(
          {
            shelves: [],
            pages: [],
            journal: { jobs: [], quarantine: [] },
            preferences: {},
          },
          ["vitrine-waiting-v1"],
        ),
      ),
      reason,
    );
  await rejectRestore(/another tab/i);
  assert.deepEqual(await rows(peer), [active, next]);
  await Promise.all([submit(owner, removed), submit(rival, promoted)]);
  await Promise.all([waitForRow(peer, removed), waitForRow(peer, promoted)]);
  const before = await rows(peer);
  assert.deepEqual(before.slice(0, 2), [active, next]);
  assert.deepEqual(
    before.slice(2).sort((a, b) => a.from.localeCompare(b.from)),
    [removed, promoted],
  );
  // Keep a real keyboard target in a third tab. Its row moves from first
  // to second, but Enter must still operate on the same chapter range.
  const focused = owner.getByRole("button", { name: /^Remove item 1, .*ash-chapter-4\// });
  await focused.focus();
  // Dispatch both actions against their controls. Concurrent pointer clicks
  // can instead land at a sibling's old coordinates while the list reflows.
  await Promise.all([
    peer.getByRole("button", { name: /^Move first,.*ash-chapter-8\// }).evaluate((b) => b.click()),
    rival
      .getByRole("button", { name: /^Remove item .*ash-chapter-6\// })
      .evaluate((b) => b.click()),
  ]);
  await owner.waitForFunction(() => {
    const queue = JSON.parse(localStorage.getItem("vitrine-waiting-v1"));
    return queue.length === 3 && queue[1].from === "8";
  });
  assert.deepEqual(await rows(owner), [active, promoted, next]);
  const moved = owner.getByRole("button", { name: /^Remove item 2, .*ash-chapter-4\// });
  assert.ok(
    await moved.evaluate((button) => button === document.activeElement),
    "A cross-tab queue edit retargeted the focused removal button",
  );
  assert.deepEqual(discoveries, [active.url]);
  console.log(
    "PASS stale enqueue, concurrent additions, reorder and removal, stable keyboard focus, restore excluded during discovery.",
  );
  // Generate distinct artwork so the recurring-credit detector won't hide pages.
  const samples = await peer.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 880;
    canvas.height = 1300;
    const ctx = canvas.getContext("2d");
    return Array.from({ length: 9 }, (_, i) => {
      ctx.fillStyle = "rgb(" + (20 + 10 * i) + ",65,65)";
      ctx.fillRect(0, 0, 880, 1300);
      return canvas.toDataURL().split(",")[1];
    });
  });
  await context.route("**/api/chapter-stream", async (route) => {
    const { urls } = route.request().postDataJSON();
    downloads.push(...urls);
    await gate.promise;
    const frames = urls.map((url, index) => {
      const bytes = Buffer.from(samples[Number(url.match(/chapter-(\d+)/)[1]) - 1], "base64");
      const header = Buffer.from(
        JSON.stringify({ index, url, mime: "image/png", byteLength: bytes.length }),
      );
      const size = Buffer.alloc(4);
      size.writeUInt32BE(header.length);
      return Buffer.concat([size, header, bytes]);
    });
    return route.fulfill({ body: Buffer.concat(frames) });
  });
  await owner.close();
  stalled = false;
  await Promise.all([resume(peer).waitFor(), resume(rival).waitFor()]);
  await rejectRestore(/empty import queue/i);
  const [stream] = await Promise.all([
    context.waitForEvent("request", (request) => request.url().endsWith("/api/chapter-stream")),
    ...[peer, rival].map((tab) => resume(tab).evaluate((button) => button.click())),
  ]);
  const worker = stream.frame().page();
  const editor = worker === peer ? rival : peer;
  await submit(editor, tail);
  await waitForRow(editor, tail);
  assert.deepEqual((await rows(worker)).slice(-3), [promoted, next, tail]);
  gate.resolve();
  await peer.waitForFunction(() => localStorage.getItem("vitrine-waiting-v1") === "[]");
  const expected = [1, 2, 8, 4, 5, 9].map(chapter);
  const jobs = await peer.evaluate(async () => {
    const journal = await window.vitrine.readImportArchive();
    return journal.jobs.map((job) => [job.url, job.state, job.missing]);
  });
  assert.deepEqual(
    jobs,
    expected
      .slice()
      .sort()
      .map((url) => [url, "complete", []]),
  );
  assert.deepEqual(discoveries, [active.url, ...expected]);
  const images = expected.map((url) => url + "page.png").sort();
  assert.deepEqual(downloads.slice().sort(), images);
  const saved = await peer.evaluate(async () => {
    const { pages } = await window.vitrine.readRawCabinet();
    return pages.map((p) => p.imageUrl).sort();
  });
  assert.deepEqual(saved, images);
  assert.deepEqual(errors, []);
  console.log(
    "PASS closed discovery owner, competing resumes, append during streaming, six releases and six page downloads without duplicates.",
  );
}
try {
  await run();
} finally {
  gate.resolve();
  await browser.close();
}

if (!focusOnly)
  await partialChapterRestart(
    output.find((item) => item.type === "chunk").code,
    [job(1), job(2)],
    submit,
  );
