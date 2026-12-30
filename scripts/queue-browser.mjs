// One isolated origin. Only discovery and image downloads are mocked.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { partialChapterRestart } from "./queue-restart.mjs";
import { pressureProbe, queuePressure } from "./queue-pressure.mjs";

const origin = "https://vitrine.test/";
const entry = fileURLToPath(new URL("queue-fixture.tsx", import.meta.url)).replaceAll("\\", "/");
const [{ output }] = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  plugins: [
    tailwind(),
    react(),
    pressureProbe,
    {
      name: "queue-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("/lib/gather.functions")) return "\0discovery";
      },
      load(id) {
        if (id === "\0discovery")
          return `
          export async function gatherPage({ data: { url }, signal }) {
            if (url === window.stallChapter) {
              window.waitingForChapter = true;
              signal?.addEventListener("abort", () => { window.chapterCancelled = true; });
              // A late provider may ignore cancellation and never resolve.
              return new Promise(() => {});
            }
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

const bundle = output.find((item) => item.type === "chunk").code;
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
// --queue-only omits the separate CDP renderer crash / restart suite.
const focusOnly = process.argv.includes("--queue-focus");
const queueOnly = process.argv.includes("--queue-only");
// --restart-only --repair-inventory isolates persistent-profile recovery
// from the separate queue tests, including in Firefox and WebKit.
const restartOnly = process.argv.includes("--restart-only");
if (restartOnly && (focusOnly || queueOnly)) throw Error("Conflicting queue test selections");
const gate = Promise.withResolvers();
async function run(browser) {
  if (!focusOnly) await queuePressure(browser, bundle, job(1), submit);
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
  await context.route(origin + "fixture.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: bundle }),
  );
  async function open(reopening = false, damaged) {
    const tab = await context.newPage();
    await tab.goto(origin);
    if (damaged)
      await tab.evaluate((raw) => localStorage.setItem("vitrine-waiting-v1", raw), damaged);
    await tab.addStyleTag({ content: output.find((item) => item.fileName.endsWith(".css")).source });
    await tab.addScriptTag({ url: origin + "fixture.js" });
    if (reopening) await tab.getByRole("button", { name: "Add titles" }).click();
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
  await checkQueueFocus(open, rows);
  assert.deepEqual(errors, []);
  if (focusOnly) return;
  // A damaged legacy queue must not choose the last of two different URLs.
  const damaged =
    '[{"url":"https://example.org/a","url":"https://example.org/private-fixture","from":"","to":""}]';
  const blocked = await open(false, damaged);
  await blocked.waitForFunction(() =>
    window.vitrine.notices().includes("Saved import queue unavailable."),
  );
  assert.doesNotMatch(await blocked.locator("body").innerText(), /private-fixture/);
  await submit(blocked, active);
  await blocked.waitForFunction(() =>
    window.vitrine.notices().includes("Could not read the saved import queue."),
  );
  assert.deepEqual(discoveries, []);
  assert.equal(await blocked.evaluate(() => localStorage.getItem("vitrine-waiting-v1")), damaged);
  await blocked.evaluate(() => localStorage.removeItem("vitrine-waiting-v1"));
  await blocked.close();
  console.log(
    "PASS ambiguous local queue refused without exposing, importing or overwriting its URLs.",
  );
  // Older backups can contain repeated requests. An intervening selection
  // makes removing the wrong occurrence observable after opening a new tab.
  const seed = await open();
  const selected = { ...active, selected: [active.url] };
  const repeated = [active, selected, active];
  await seed.evaluate(async (jobs) => {
    const api = window.vitrine;
    const key = "vitrine-waiting-v1";
    const copy = {
      shelves: (await api.readRawCabinet()).shelves,
      pages: [],
      journal: { jobs: [], quarantine: [] },
      preferences: { [key]: JSON.stringify(jobs.slice(0, 2)) },
    };
    const full = await api.encodeBackup(copy);
    copy.preferences[key] = JSON.stringify(jobs);
    const delta = await api.encodeBackup(copy, full);
    await api.restoreCabinetCopy(await api.decodeBackup(delta, full), [key]);
  }, repeated);
  await seed.close();
  const owner = await open();
  assert.deepEqual(await rows(owner), repeated);
  const remove = (index) =>
    owner.getByRole("button", { name: new RegExp("^Remove item " + index + ",") });
  await remove(3).click();
  await remove(3).waitFor({ state: "hidden" });
  assert.deepEqual(await rows(owner), [active, selected]);
  await remove(2).click();
  await remove(2).waitFor({ state: "hidden" });
  assert.deepEqual(await rows(owner), [active]);
  console.log(
    "PASS restored full and incremental queue, removed just the requested occurrence after reopening.",
  );

  const peer = await open();
  const rival = await open();
  const resume = (tab) => tab.getByRole("button", { name: "Resume queue", exact: true });
  await submit(owner, active);
  await owner.waitForFunction(() => window.stalls === 1);
  const stop = (tab) => tab.getByRole("button", { name: "Stop", exact: true });
  const stopped = (tab) => tab.locator('#vt-import [aria-live="polite"][aria-busy=false]');
  await stop(owner).press("Enter");
  await resume(owner).waitFor();
  assert.match(await stopped(owner).innerText(), /Import stopped/);
  await stopped(owner).and(owner.locator(":focus")).waitFor();
  assert.deepEqual(await rows(owner), [active]);
  assert.deepEqual(discoveries.splice(0), [active.url]);
  await resume(owner).click();
  await owner.waitForFunction(() => window.stalls === 2);
  console.log("PASS Stop interrupts stalled discovery, retains its range and releases ownership.");
  await submit(peer, next);
  await waitForRow(peer, next);
  await submit(peer, next);
  await peer.waitForFunction(() => window.vitrine.notices().includes("Already queued."));
  assert.deepEqual(await rows(peer), [active, next], "A second tab duplicated or replaced a range");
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
  // Both actions move the other tab's button. Dispatch to the actual
  // elements so a pointer-up cannot land on a different row during reorder.
  await Promise.all(
    [
      peer.getByRole("button", { name: /^Move first,.*ash-chapter-8\// }),
      rival.getByRole("button", { name: /^Remove item .*ash-chapter-6\// }),
    ].map((button) => button.evaluate((element) => element.click())),
  );
  await owner.waitForFunction(() => {
    const queue = JSON.parse(localStorage.getItem("vitrine-waiting-v1"));
    return queue.length === 3 && queue[1].from === "8";
  });
  assert.deepEqual(await rows(owner), [active, promoted, next]);
  assert.deepEqual(discoveries, [active.url]);
  console.log(
    "PASS stale enqueue, concurrent additions, reorder and removal, restore excluded during discovery.",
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
  await editor.close();
  const reopened = await open(true);
  await submit(reopened, active);
  await reopened.waitForFunction(
    () =>
      document.body.textContent.includes("Import finished") &&
      localStorage.getItem("vitrine-waiting-v1") === "[]",
  );
  assert.deepEqual(downloads.slice().sort(), images);
  assert.deepEqual(
    await reopened.evaluate(async () =>
      (await window.vitrine.readRawCabinet()).pages.map((page) => page.imageUrl).sort(),
    ),
    images,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS resubmitted a completed range after reopening with no extra downloads or pages.",
  );
  await reopened.close();
  await worker.evaluate((url) => {
    window.stallChapter = url;
  }, chapter(7));
  await submit(worker, job(6, 7));
  await worker.waitForFunction(() => window.waitingForChapter);
  await stop(worker).press("Enter");
  await stop(worker).waitFor({ state: "hidden", timeout: 5000 });
  assert.equal(await worker.evaluate(() => window.chapterCancelled), true);
  assert.match(await stopped(worker).innerText(), /Import stopped/);
  assert.deepEqual(errors, []);
  console.log(
    "PASS Stop cancels a stalled parallel chapter request even when the provider stays pending.",
  );
}
if (!restartOnly) {
  const browser = await launchFixtureBrowser();
  try {
    await run(browser);
  } finally {
    gate.resolve();
    await browser.close();
  }
}

if (!queueOnly && !focusOnly)
  await partialChapterRestart(
    bundle,
    [job(1), job(2)],
    submit,
  );


// --queue-focus runs only these portable two-tab keyboard cases.
async function checkQueueFocus(open, rows) {
  const otherRange = { ...next, from: "7", to: "8" };
  const seed = await open();
  await seed.evaluate(
    (jobs) => localStorage.setItem("vitrine-waiting-v1", JSON.stringify(jobs)),
    [next, otherRange],
  );
  await seed.close();
  const peer = await open();
  const rival = await open();
  await peer.setViewportSize({ width: 320, height: 240 });
  await peer.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  const queue = (tab) => tab.getByRole("region", { name: "Waiting imports" });
  const assertFocus = async (target) => {
    await target.waitFor();
    assert(
      await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el === document.activeElement && r.top >= 0 && r.bottom <= innerHeight &&
          r.left >= 0 && r.right <= innerWidth;
      }),
      String(target) + " must be focused and visible",
    );
  };
  await peer.locator("#from-chapter").press("Tab");
  await assertFocus(peer.locator("#to-chapter"));
  assert(await peer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const move = (tab) => queue(tab).getByRole("button", { name: /^Move first, item 2,/ });
  assert.equal(
    await move(peer).evaluate(
      (el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent,
    ),
    "7 to 8",
  );
  const firstRange = (tab) => queue(tab).getByRole("group", { name: /Item 1 of 2.*7 to 8/ });
  const remove = (group) => group.getByRole("button", { name: /^Remove/ });
  const secondRange = queue(peer).getByRole("group", { name: /Item 2 of 2.*7 to 8/ });
  // The same Remove button can move completely outside a short viewport.
  await move(peer).focus();
  await peer.keyboard.press("Tab");
  await assertFocus(remove(secondRange));
  await move(rival).press("Enter");
  await assertFocus(remove(firstRange(peer)));
  await move(rival).press("Enter");
  await assertFocus(remove(secondRange));
  // The URL alone does not distinguish these requests. Promote the second
  // range, then let the other tab remove the exact row that has focus.
  await move(peer).press("Enter");
  await assertFocus(firstRange(peer));
  assert.deepEqual(await rows(peer), [otherRange, next]);
  await peer.keyboard.press("Tab");
  await assertFocus(remove(firstRange(peer)));
  await remove(firstRange(rival)).press("Enter");
  const remaining = (tab) => queue(tab).getByRole("group", { name: /Item 1 of 1.*4 to 5/ });
  await assertFocus(remaining(peer));
  await peer.keyboard.press("Enter");
  assert.deepEqual(await rows(peer), [next]);
  await remove(remaining(rival)).press("Enter");
  await assertFocus(peer.getByRole("status").filter({ hasText: "No waiting imports." }));
  assert.deepEqual(await rows(peer), []);
  await peer.close();
  await rival.close();
  console.log(
    "PASS 320 × 240 at 200% text, same-address range promotion, peer reorder, removal and empty queue focus.",
  );
}
