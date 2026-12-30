// A real local HTTP response stalls in the middle of a frame after the first
// durable batch. Kill the owner renderer, then restart with the same test profile.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import { fallbackProbe } from "./queue-fallback.mjs";

export async function partialChapterRestart(bundle, queue, submit) {
  // node scripts/queue-browser.mjs --stop-stream exercises keyboard cancellation.
  if (process.argv.includes("--stop-stream")) return restart(bundle, queue, submit, null, "stop");
  // node scripts/queue-browser.mjs --repair-inventory runs the two-shelf restart check.
  if (process.argv.includes("--repair-inventory")) return restart(bundle, queue, submit, "repair");
  // node scripts/queue-browser.mjs --versionchange targets the interrupted upgrade.
  if (process.argv.includes("--versionchange"))
    return restart(bundle, queue, submit, null, "versionchange");
  for (const drift of [null, "truncated", "reordered"]) await restart(bundle, queue, submit, drift);
  await restart(bundle, queue, submit, null, "versionchange");
  await restart(bundle, queue, submit, "repair");
  await restart(bundle, queue, submit, null, "stop");
}

async function restart(bundle, queue, submit, drift, mode = "crash") {
  const channel = process.env.VITRINE_BROWSER || "chrome";
  const engine = channel === "firefox" ? firefox : channel === "webkit" ? webkit : chromium;
  if (mode === "crash" && drift !== "repair" && engine !== chromium)
    throw Error("Renderer crash checks require Chromium. Use --repair-inventory or --versionchange.");
  const versionchange = mode === "versionchange";
  const repair = drift === "repair";
  let interrupted;
  const inventory = Object.fromEntries(
    queue.map(({ url }, i) => [
      url,
      Array.from({ length: i ? 2 : repair ? 4 : 14 }, (_, j) => ({
        url: url + "page-" + (j + 1) + ".png",
        alt: "Page " + (j + 1),
        kind: "page",
      })),
    ]),
  );
  const [first, second] = Object.values(inventory).map((images) => images.map(({ url }) => url));
  const all = [...first, ...second];
  const bytes = new Map();
  const fallback = mode === "stop" ? fallbackProbe(bytes) : null;
  const errors = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    // Load the fixture like a normal script. Sending the full bundle as
    // an evaluation argument duplicated it in every renderer during restarts.
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      response.end(bundle);
      return;
    }
    if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end('<!doctype html><div id="root"></div>');
      return;
    }
    if (fallback && request.url.startsWith("/api/image?")) return fallback.image(request, response);
    if (request.url !== "/api/chapter-stream" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const { urls } = JSON.parse(body);
      requests.push(urls);
      if (fallback?.rejectStream) return response.writeHead(503).end();
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      const frames = urls.map((url, index) => {
        const data = bytes.get(url);
        const header = Buffer.from(
          JSON.stringify({ index, url, mime: "image/png", byteLength: data.length }),
        );
        const size = Buffer.alloc(4);
        size.writeUInt32BE(header.length);
        return Buffer.concat([size, header, data]);
      });
      if (requests.length === 1 && !repair) {
        // Non-contiguous, out of order. Half a frame must never become a saved image.
        interrupted = response;
        for (const i of delivery) response.write(frames[i]);
        response.write(frames[3].subarray(0, frames[3].length / 2));
      } else response.end(Buffer.concat(frames));
    } catch (error) {
      errors.push(error.message);
      response.destroy();
    }
  });
  const delivery = [12, 7, 2, 0, 1, 13, 5, 8, 9, 4];
  const committed = delivery.map((i) => first[i]).sort();
  const profile = await mkdtemp(join(tmpdir(), "vitrine-queue-"));
  let context;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    async function launch() {
      context = await engine.launchPersistentContext(profile, {
        channel: engine === chromium ? channel : undefined,
        serviceWorkers: "block",
      });
      context.setDefaultTimeout(15000);
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await context.addInitScript((images) => {
        window.inventory = images;
        window.discover = async () => Object.keys(images);
      }, inventory);
    }
    async function open(reopening = false) {
      const tab = await context.newPage();
      tab.on("pageerror", (error) => errors.push(error.message));
      await tab.goto(origin);
      await tab.addScriptTag({ url: origin + "/fixture.js" });
      if (reopening) await tab.getByRole("button", { name: "Add titles" }).click();
      await tab.locator("#page-url").waitFor();
      return tab;
    }
    const stored = (tab) =>
      tab.evaluate(async () => {
        const { pages, issues } = await window.vitrine.readRawCabinet();
        const { jobs, quarantine } = await window.vitrine.readImportArchive();
        const saved = await Promise.all(
          pages.map(async ({ id, imageUrl, sourceDigest, blob, order }) => ({
            id,
            imageUrl,
            sourceDigest,
            order,
            hash: [
              ...new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
            ]
              .map((b) => b.toString(16).padStart(2, "0"))
              .join(""),
          })),
        );
        return {
          saved: saved.sort((a, b) => a.order - b.order),
          jobs,
          quarantine,
          issues,
          rows: JSON.parse(localStorage.getItem("vitrine-waiting-v1")),
        };
      });
    await launch();
    const owner = await open();
    const peer = await open();
    const samples = await peer.evaluate((count) => {
      const canvas = document.createElement("canvas");
      canvas.width = 880;
      canvas.height = 1300;
      const ctx = canvas.getContext("2d");
      return Array.from({ length: count }, (_, i) => {
        ctx.fillStyle = "rgb(" + (20 + i * 10) + ",70,75)";
        ctx.fillRect(0, 0, 880, 1300);
        return canvas.toDataURL().split(",")[1];
      });
    }, all.length);
    all.forEach((url, i) => bytes.set(url, Buffer.from(samples[i], "base64")));
    if (repair) {
      // Two requests can have the same URL and range but different selected
      // releases. A peer reordering them must not retarget keyboard removal.
      const selected = { ...queue[0], selected: [queue[0].url] };
      await owner.evaluate(
        (rows) => {
          localStorage.setItem("vitrine-waiting-v1", JSON.stringify(rows));
          window.dispatchEvent(new Event("focus"));
        },
        [queue[0], selected],
      );
      const remove = (index) =>
        owner.getByRole("button", { name: new RegExp("^Remove item " + index + ",") });
      await remove(1).focus();
      await peer.getByRole("button", { name: /^Move first, item 2,/ }).click();
      await owner
        .getByRole("region", { name: "Waiting imports" })
        .locator("div")
        .filter({ has: remove(1) })
        .last()
        .getByText("1 selected releases")
        .waitFor();
      assert.equal(
        await remove(2).evaluate((button) => button === document.activeElement),
        true,
        "A peer reorder retargeted keyboard removal",
      );
      await owner.keyboard.press("Enter");
      await remove(2).waitFor({ state: "hidden" });
      assert.deepEqual((await stored(owner)).rows, [selected]);
      await remove(1).click();
      await remove(1).waitFor({ state: "hidden" });
      console.log(
        "PASS keyboard removal stayed on the original request after a peer reordered two matching URLs.",
      );
      // A nested join and a held page contain the first two originals.
      // An original on a different shelf uses the third URL. It cannot
      // satisfy this chapter's gap, even inside a join on the right shelf.
      await owner.evaluate(
        async ({ url, expected, samples, hashes }) => {
          const page = (id, index, shelfId = "s", originals) => {
            const bytes = Uint8Array.from(atob(samples[index ?? 0]), (c) => c.charCodeAt(0));
            return {
              id,
              title: id,
              shelfId,
              sourcePage: url,
              sourceDigest: hashes[index ?? 0],
              imageUrl: expected[index] ?? "",
              width: 880,
              height: 1300,
              artist: "",
              host: "example.org",
              notes: "",
              tags: [],
              savedAt: 1,
              order: 0,
              mime: "image/png",
              bytes: bytes.length,
              blob: new Blob([bytes], { type: "image/png" }),
              originals,
            };
          };
          const join = page("joined", null, "s", [
            page("other", 2, "t"),
            page("inner", null, "s", [page("second", 1)]),
          ]);
          const held = page("hidden", null, "t", [page("first", 0)]);
          held.joinedIds = ["retired-join"];
          held.relinkedIds = ["retired-page"];
          await window.vitrine.restoreCabinetCopy(
            {
              shelves: ["unsorted", "s", "t"].map((id) => ({ id, name: id, createdAt: 0 })),
              pages: [join],
              journal: {
                jobs: [
                  {
                    url,
                    label: "Chapter 1",
                    shelfId: "s",
                    state: "pending",
                    expected,
                    missing: expected,
                    reason: "Interrupted",
                  },
                ],
                quarantine: [{ id: "hold", rowKey: "chapter", reason: "review", input: held }],
              },
              preferences: {},
            },
            [],
          );
        },
        {
          url: queue[0].url,
          expected: first,
          samples,
          hashes: first.map((url) => createHash("sha256").update(bytes.get(url)).digest("hex")),
        },
      );
      async function audit() {
        await context.close();
        await launch();
        const tab = await open(true);
        const button = (name) => tab.getByRole("button", { name, exact: true });
        await button("Cabinet backup").click();
        await button("Verify cabinet").click();
        const status = tab
          .getByRole("dialog")
          .getByRole("status")
          .filter({ hasText: /findings?/ });
        await status.waitFor();
        return { tab, button, summary: await status.innerText() };
      }
      const before = await audit();
      assert.match(before.summary, /\b1 findings?\b/);
      await before.button("Repair missing pages").click();
      await before.tab.waitForFunction(() => document.body.textContent.includes("Import finished"));
      assert.deepEqual(requests, [first.slice(2)]);
      const after = await audit();
      assert.match(after.summary, /\b0 findings/);
      assert.match(after.summary, /\b0 without an original checksum/);
      const actual = await stored(after.tab);
      assert.deepEqual(actual.saved.map((p) => p.imageUrl).sort(), ["", ...first.slice(2)]);
      assert.deepEqual(
        actual.jobs.map((job) => [job.state, job.missing]),
        [["complete", []]],
      );
      assert.deepEqual(
        actual.quarantine.map((row) => row.id),
        ["hold"],
      );
      assert.deepEqual([...errors, ...actual.issues], []);
      console.log(
        "PASS cold audit and repair agree on nested originals and held pages by shelf, two gaps downloaded and zero findings after restart.",
      );
      // Pause a reimport after the cabinet refresh, before it reads the
      // journal. A peer must not move the hold between those two reads.
      await after.tab.keyboard.press("Escape");
      const reviewer = await open(true);
      const held = reviewer.getByText("Held for review (1)", { exact: true });
      await held.click();
      const restore = reviewer.getByRole("button", { name: "Restore", exact: true });
      await after.tab.evaluate((job) => {
        const discover = window.discover;
        window.discover = async (url) => {
          await new Promise((resolve) => {
            window.resumeDiscovery = resolve;
          });
          return discover(url);
        };
        localStorage.setItem(
          "vitrine-waiting-v1",
          JSON.stringify([{ ...job, selected: [job.url] }]),
        );
        window.dispatchEvent(new Event("focus"));
      }, queue[0]);
      await after.tab.getByRole("button", { name: "Resume queue" }).click();
      await after.tab.waitForFunction(() => !!window.resumeDiscovery);
      const refused = async (message) => {
        // Each conflict must emit its own refusal. A matching notice
        // from an earlier click must not satisfy a later assertion.
        const count = await reviewer.evaluate(() => window.vitrine.notices().length);
        await restore.click();
        const next = await reviewer.waitForFunction(
          (start) =>
            window.vitrine
              .notices()
              .slice(start)
              .find((value) => typeof value === "string"),
          count,
        );
        const notice = await next.jsonValue();
        assert.ok(notice.includes(message), `Expected "${message}", got "${notice}"`);
      };
      await refused("Another tab is importing");
      await after.tab.evaluate(() => window.resumeDiscovery());
      await after.tab.waitForFunction(async () => {
        const { held } = await navigator.locks.query();
        return (
          localStorage.getItem("vitrine-waiting-v1") === "[]" &&
          !held.some((lock) => lock.name === "vitrine-restore")
        );
      });
      assert.deepEqual(requests, [first.slice(2)], "reimport downloaded a transferred original");
      assert.deepEqual(
        (await stored(reviewer)).quarantine.map((row) => row.id),
        ["hold"],
      );
      // A newer notebook link can claim the nested original, a previous
      // join or a manually relinked alias. Keep both owners unchanged.
      const edit = (id, unlink) =>
        after.tab.evaluate(
          async ({ id, unlink }) => {
            const api = window.vitrine;
            const joined = (await api.readRawCabinet()).pages.find((p) => p.id === "joined");
            await api.changePageLink(joined, id, unlink);
          },
          { id, unlink },
        );
      for (const id of ["first", "retired-join", "retired-page"]) {
        await edit(id, false);
        await refused("page ID is already in use");
        const conflict = await stored(reviewer);
        assert.deepEqual(
          conflict.quarantine.map((row) => row.id),
          ["hold"],
        );
        assert.deepEqual(conflict.saved, actual.saved);
        // Unlink fails if the rejected transaction lost the peer's edit.
        await edit(id, true);
      }
      await restore.click();
      await held.waitFor({ state: "hidden" });
      const final = await audit();
      assert.match(final.summary, /\b0 findings/);
      const copies = await final.tab.evaluate(async () => {
        const { pages } = await window.vitrine.readRawCabinet();
        return pages
          .filter((p) => p.title === "hidden")
          .map((p) => [p.originals[0].id, p.joinedIds, p.relinkedIds]);
      });
      assert.deepEqual(copies, [["first", ["retired-join"], ["retired-page"]]]);
      assert.deepEqual((await stored(final.tab)).quarantine, []);
      assert.deepEqual(errors, []);
      console.log(
        "PASS reimport and three peer link conflicts kept the held page. Retry preserved its original and both aliases once after restart.",
      );
      return;
    }
    await submit(owner, queue[0]);
    // Poll in-page so a pending IDB promise cannot count as a truthy predicate.
    await peer.evaluate(async (count) => {
      const deadline = performance.now() + 15000;
      while ((await window.vitrine.readRawCabinet()).pages.length !== count) {
        if (performance.now() >= deadline) throw Error("No durable first batch");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }, committed.length);
    await submit(peer, queue[1]);
    await peer.waitForFunction(
      () => JSON.parse(localStorage.getItem("vitrine-waiting-v1")).length === 2,
    );
    const before = await stored(peer);
    assert.deepEqual(before.rows, queue);
    assert.deepEqual(before.saved.map((p) => p.imageUrl).sort(), committed);
    assert.equal(before.jobs[0].state, "pending");
    assert.deepEqual(before.jobs[0].expected, first);
    assert.deepEqual(requests, [first]);
    if (fallback) {
      // Keep the HTTP response open mid-frame. Only the browser can close it.
      await Promise.all([
        once(interrupted, "close", { signal: AbortSignal.timeout(8000) }),
        owner.getByRole("button", { name: "Stop", exact: true }).press("Enter"),
      ]);
      assert.equal(interrupted.writableEnded, false);
      await owner.getByRole("button", { name: "Resume queue", exact: true }).waitFor();
      const gaps = first.filter((url) => !committed.includes(url));
      const verifyPartial = async () => {
        const partial = await stored(peer);
        assert.deepEqual(partial.rows, [queue[1]]);
        assert.deepEqual(partial.saved, before.saved);
        assert.equal(partial.jobs[0].state, "incomplete");
        assert.deepEqual(partial.jobs[0].missing, gaps);
      };
      await verifyPartial();
      assert.deepEqual(requests, [first]);
      await fallback.check(owner, queue[0].url, gaps, verifyPartial);
      const incomplete = owner.getByRole("region", { name: "Incomplete imports" });
      await incomplete.getByRole("button", { name: "Retry", exact: true }).press("Enter");
      await owner
        .locator('#vt-import [aria-busy="false"]')
        .filter({ hasText: "Import finished" })
        .waitFor();
      const fixed = await stored(peer);
      assert.deepEqual(requests, [first, gaps, gaps, gaps]);
      assert.deepEqual(fixed.rows, [queue[1]]);
      assert.deepEqual(
        fixed.saved.map((p) => p.imageUrl),
        first,
      );
      assert.deepEqual(
        fixed.saved.filter((p) => committed.includes(p.imageUrl)),
        before.saved,
      );
      assert.equal(fixed.jobs[0].state, "complete");
      assert.deepEqual([...errors, ...fixed.issues, ...fixed.quarantine], []);
      console.log(
        "PASS keyboard Stop closed an unfinished HTTP response, retained 10 pages and the waiting job, and Retry fetched only 4 gaps.",
      );
      return;
    }
    if (versionchange) {
      // A failed peer upgrade closes existing v1 connections but leaves
      // their stores intact. Complete the partial response after invalidation.
      await peer.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const request = indexedDB.open("vitrine-imports", 2);
            const timer = setTimeout(() => reject(Error("Blocked journal upgrade")), 10000);
            request.onupgradeneeded = () => request.transaction.abort();
            request.onerror = () => {
              clearTimeout(timer);
              if (request.error.name === "AbortError") resolve();
              else reject(request.error);
            };
            request.onsuccess = () => reject(Error("Unexpected upgrade"));
          }),
      );
      interrupted.end();
      await owner.waitForFunction(async () => {
        const { held } = await navigator.locks.query();
        return !held.some((lock) => lock.name === "vitrine-import-worker");
      });
      assert.deepEqual(
        await owner.evaluate(() => JSON.parse(localStorage.getItem("vitrine-waiting-v1"))),
        queue,
      );
    } else {
      const session = await context.newCDPSession(owner);
      const crashed = owner.waitForEvent("crash");
      void session.send("Page.crash").catch(() => {});
      await crashed;
    }
    await context.close();
    await launch();
    const a = await open(true),
      b = await open(true);
    assert.deepEqual(await stored(a), before);
    if (drift)
      await Promise.all(
        [a, b].map((tab) =>
          tab.evaluate(
            ({ url, drift }) => {
              const images = window.inventory[url];
              if (drift === "truncated") images.shift();
              else images.reverse();
            },
            { url: queue[0].url, drift },
          ),
        ),
      );
    const resume = (tab) => tab.getByRole("button", { name: "Resume queue", exact: true });
    await Promise.all([resume(a).waitFor(), resume(b).waitFor()]);
    await Promise.all([a, b].map((tab) => resume(tab).evaluate((button) => button.click())));
    await a.waitForFunction(() => localStorage.getItem("vitrine-waiting-v1") === "[]");
    const gaps = first.filter((url) => !committed.includes(url));
    if (drift) {
      const stopped = await stored(b);
      assert.deepEqual(requests, [first, second]);
      assert.equal(stopped.jobs[0].state, "incomplete");
      assert.deepEqual(stopped.jobs[0].expected, first);
      assert.deepEqual(stopped.jobs[0].missing, gaps);
      assert.deepEqual(
        stopped.saved.filter((p) => first.includes(p.imageUrl)),
        before.saved,
      );
      // This new tab discovers the original inventory again. Recover via the journal,
      // with no queue recreation and no repeated downloads of committed pages.
      const retry = await open(true);
      const incomplete = retry.getByRole("region", { name: "Incomplete imports" });
      await incomplete.getByText(/Source inventory or page order changed/).waitFor();
      await incomplete.getByRole("button", { name: "Retry", exact: true }).click();
      await retry.evaluate(async () => {
        const deadline = performance.now() + 15000;
        while ((await window.vitrine.readImportArchive()).jobs[0]?.state !== "complete") {
          if (performance.now() >= deadline) throw Error("Retry did not complete");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      });
      await incomplete.waitFor({ state: "hidden" });
    }
    const after = await stored(b);
    assert.deepEqual(requests, drift ? [first, second, gaps] : [first, gaps, second]);
    assert.deepEqual(
      after.saved.map((p) => p.imageUrl),
      all,
    );
    assert.deepEqual(
      after.saved.filter((p) => committed.includes(p.imageUrl)),
      before.saved,
    );
    for (const { hash, sourceDigest, imageUrl } of after.saved) {
      assert.equal(hash, sourceDigest);
      assert.equal(hash, createHash("sha256").update(bytes.get(imageUrl)).digest("hex"));
    }
    assert.deepEqual(
      after.jobs.map((j) => [j.url, j.state, j.expected, j.missing]),
      queue.map(({ url }, i) => [url, "complete", i ? second : first, []]),
    );
    assert.deepEqual([...errors, ...after.issues, ...after.quarantine], []);
    console.log(
      drift
        ? "PASS " +
            drift +
            " inventory refused with original positions and 4 gaps retained, Retry finished against the original source."
        : versionchange
          ? "PASS peer upgrade mid-frame kept both waiting requests, 10 committed pages, then fetched 4 gaps and 2 queued pages. All hashes and order verified."
          : "PASS renderer crash mid-frame and Chromium restart: 10 committed pages retained, competing resumes retrieved only 4 gaps and 2 queued pages, all 16 hashes and positions verified.",
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await context?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 4 });
  }
}
