// Run from the repository root after npm ci: node scripts/import-regression.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".import-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/entry.tsx"></script>',
  );
  await writeFile(
    join(dir, "entry.tsx"),
    `
    import "../src/styles.css";
    import {createRoot} from "react-dom/client";
    import {CabinetApp} from "../src/components/cabinet/app";
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async ({data}) => data.url.includes("offline/") ? Promise.reject(new Error("Offline")) : data.url.includes("chapter-12.10/") ? new Promise(()=>{}) : ({
      pageUrl:data.url,host:"example.org",siteName:"Test",credit:"",title:"Ash Chapter 1",
      images:Array.from({length:6},(_,i)=>({url:"https://example.org/ash/"+i+".png",alt:"Chapter 1 image "+(i+1),kind:"page"})),follow:data.url.includes("chapter-12.1/") ?
        ["12.10","12B","13"].map(x=>"https://example.org/comic/ash-chapter-"+x+"/") : []
    });
  `,
  );
  await build({
    root: dir,
    logLevel: "error",
    configFile: false,
    plugins: [tailwind(), react()],
    resolve: {
      alias: {
        "@/lib/gather.functions": join(dir, "source.ts"),
        "@": join(root, "src"),
      },
    },
  });
  browser = await chromium.launch({
    channel: process.env.VITRINE_BROWSER || "chrome",
    headless: true,
  });
  for (const fault of ["error", "truncated"]) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(10000);
    // Serve only this build and the synthetic chapter stream. No live network.
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
      )
        return route.abort();
      return route.fulfill({
        path: join(dir, "dist", url.pathname === "/" ? "index.html" : url.pathname),
      });
    });
    await page.goto(origin);
    const image = async (width, height) =>
      Buffer.from(
        await page.evaluate(
          ([w, h]) => {
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#414141";
            ctx.fillRect(0, 0, w, h);
            return canvas.toDataURL().split(",")[1];
          },
          [width, height],
        ),
        "base64",
      );
    const ordinary = await image(880, 1300);
    const credit = await image(1000, 1346);
    const requests = [];
    await page.route("**/api/chapter-stream", (route) => {
      const { urls } = route.request().postDataJSON();
      requests.push(urls);
      const frames = urls.map((url, index) => {
        const bad = fault === "error" && index === 2 && requests.length === 1;
        const body = bad ? Buffer.alloc(0) : url.endsWith("/0.png") ? credit : ordinary;
        const header = Buffer.from(
          JSON.stringify({
            index,
            url,
            mime: "image/png",
            byteLength: body.length,
            error: bad ? "Page unavailable" : undefined,
          }),
        );
        const size = Buffer.alloc(4);
        size.writeUInt32BE(header.length);
        return Buffer.concat([size, header, body]);
      });
      const data = Buffer.concat(frames);
      return route.fulfill({
        body: fault === "truncated" && requests.length === 1 ? data.subarray(0, -15) : data,
      });
    });
    const waitForCounts = async (state, count, held) => {
      for (let i = 0; i < 100; i++) {
        if (
          await page.evaluate(
            async ([expected, pageCount, heldCount]) => {
              function request(req) {
                return new Promise((resolve, reject) => {
                  req.onsuccess = () => resolve(req.result);
                  req.onerror = () => reject(req.error);
                });
              }
              const db = await request(indexedDB.open("vitrine-imports"));
              const cabinet = await request(indexedDB.open("vitrine"));
              try {
                const jobs = await request(db.transaction("jobs").objectStore("jobs").getAll());
                const quarantine = await request(
                  db.transaction("quarantine").objectStore("quarantine").count(),
                );
                const saved = await request(
                  cabinet.transaction("pieces").objectStore("pieces").count(),
                );
                // Repair starts with a formerly complete record. A read of
                // that record followed by six saved pages can straddle the
                // pending transition. Require a fresh completion before reload.
                const latest = await request(db.transaction("jobs").objectStore("jobs").getAll());
                return (
                  latest.length === 1 &&
                  latest[0].state === expected &&
                  jobs.length === 1 &&
                  jobs[0].state === expected &&
                  saved === pageCount &&
                  quarantine === heldCount
                );
              } finally {
                db.close();
                cabinet.close();
              }
            },
            [state, count, held],
          )
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      throw new Error(
        "Expected " +
          state +
          " with " +
          count +
          " saved / " +
          held +
          " held. Got " +
          (await page.locator("body").innerText()),
      );
    };
    const button = (name) => page.getByRole("button", { name, exact: true });
    const offlineJobs = ["offline", "ash-chapter-2"].map((x) => ({
      url: "https://example.org/comic/" + x + "/",
      from: "",
      to: "",
    }));
    await page.evaluate(
      (jobs) => localStorage.setItem("vitrine-waiting-v1", JSON.stringify(jobs)),
      offlineJobs,
    );
    await page.reload();
    await button("Resume queue").click();
    await page.waitForFunction(() => document.body.textContent.includes("Import failed"));
    await button("Resume queue").waitFor();
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem("vitrine-waiting-v1"))),
      offlineJobs,
    );
    await page
      .getByRole("button", { name: /^Remove item / })
      .first()
      .click();
    await page.getByRole("button", { name: /^Remove item 2,/ }).waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /^Remove item / }).click();
    await page.getByRole("region", { name: "Waiting imports" }).waitFor({ state: "hidden" });
    console.log("PASS offline discovery paused and preserved both queued jobs.");
    const stalled = "https://example.org/comic/ash-chapter-12.10/";
    await page.locator("#page-url").fill("https://example.org/comic/ash-chapter-12.1/");
    await page.locator("#from-chapter").fill("12.10");
    await page.locator("#to-chapter").fill("13");
    await button("Preview releases").click();
    const preview = page.getByRole("region", { name: "Release preview" });
    await preview.waitFor();
    assert.equal(await preview.getByRole("checkbox").count(), 2);
    await button("Select none").click();
    assert.equal(await button("Import selected releases").isDisabled(), true);
    await preview.getByRole("checkbox", { name: /12\.10/ }).check();
    assert.equal(requests.length, 0);
    await button("Import selected releases").click();
    await button("Stop").waitFor();
    await page.reload();
    const recovered = page.getByRole("region", { name: "Waiting imports" });
    await recovered.waitFor();
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem("vitrine-waiting-v1"))[0].selected),
      [stalled],
    );
    await page.getByRole("button", { name: /^Remove item / }).click();
    await page.getByRole("region", { name: "Waiting imports" }).waitFor({ state: "hidden" });
    console.log("PASS release selection and recovery preserved only 12.10, no images fetched.");
    await page.locator("#page-url").fill(stalled);
    await page.locator("#from-chapter").fill("12.10");
    await page.locator("#to-chapter").fill("13A");
    await button("Import").click();
    await button("Stop").waitFor();
    await page.locator("#page-url").fill("https://example.org/comic/ash-chapter-13/");
    await page.locator("#from-chapter").fill("13");
    await page.locator("#to-chapter").fill("14");
    await button("Queue").click();
    await page.getByRole("button", { name: /Remove item .*ash-chapter-13/ }).waitFor();
    await page.reload();
    const interrupted = page.getByRole("region", { name: "Waiting imports" });
    await interrupted.waitFor();
    assert.match(
      await interrupted.innerText(),
      /ash-chapter-12\.10[\s\S]*12\.10 to 13A[\s\S]*ash-chapter-13[\s\S]*13 to 14/,
    );
    await page
      .getByRole("button", { name: /^Remove item / })
      .first()
      .click();
    await page.getByRole("button", { name: /^Remove item 2,/ }).waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /^Remove item / }).click();
    await page.getByRole("region", { name: "Waiting imports" }).waitFor({ state: "hidden" });
    await page.locator("#from-chapter").fill("");
    await page.locator("#to-chapter").fill("");
    console.log("PASS interrupted discovery retained active and waiting ranges in order.");
    await page.locator("#page-url").fill("https://example.org/comic/ash-chapter-1/");
    await page.locator("form").getByRole("button", { name: "Import", exact: true }).click();
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await retry.waitFor();
    await waitForCounts("incomplete", 4, 1);
    await page.reload();
    await retry.click();
    await waitForCounts("complete", 5, 1);
    assert.deepEqual(
      requests.map((urls) => urls.length),
      [6, 1],
    );
    assert.deepEqual(requests[1], [
      "https://example.org/ash/" + (fault === "error" ? 2 : 5) + ".png",
    ]);
    await page.reload();
    const review = page.locator("details").filter({ hasText: "Held for review" });
    await review.locator("summary").click();
    await review.getByRole("button", { name: "Restore", exact: true }).click();
    await waitForCounts("complete", 6, 0);
    // Lose one stored page without touching the complete import journal.
    // This exercises the cabinet verifier rather than an existing retry item.
    const missingUrl = "https://example.org/ash/1.png";
    const readPages = async (removeUrl = null) =>
      page.evaluate(async (target) => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("vitrine");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          return await new Promise((resolve, reject) => {
            const tx = db.transaction("pieces", target ? "readwrite" : "readonly");
            const store = tx.objectStore("pieces");
            const request = store.getAll();
            request.onsuccess = () => {
              if (!target) return;
              const match = request.result.find((row) => row.imageUrl === target);
              if (!match) return tx.abort();
              store.delete(match.id);
            };
            tx.onabort = () => reject(tx.error ?? Error("Fixture page absent"));
            tx.oncomplete = () =>
              resolve(
                Object.fromEntries(
                  request.result.map((row) => [
                    row.imageUrl,
                    { id: row.id, digest: row.sourceDigest },
                  ]),
                ),
              );
          });
        } finally {
          db.close();
        }
      }, removeUrl);
    const before = await readPages(missingUrl);
    await waitForCounts("complete", 5, 0);
    await page.reload();
    const verify = async () => {
      await button("Cabinet backup").click();
      await button("Verify cabinet").click();
    };
    await verify();
    await button("Repair missing pages").click();
    await waitForCounts("complete", 6, 0);
    await page.reload();
    const repaired = await readPages();
    assert.deepEqual(requests.slice(2), [[missingUrl]]);
    assert.deepEqual(Object.keys(repaired).sort(), Object.keys(before).sort());
    for (const [url, original] of Object.entries(before)) {
      assert.match(original.digest, /^[a-f0-9]{64}$/);
      assert.equal(repaired[url].digest, original.digest);
      if (url !== missingUrl) assert.equal(repaired[url].id, original.id);
    }
    await verify();
    const report = page.getByRole("dialog").getByRole("status");
    // Wait for the post-repair checksum sweep, independently of the
    // click deadline. Still require a completed report and no findings.
    await report.filter({ hasText: /\b\d+ findings\b/ }).waitFor({ timeout: 30000 });
    assert.match(await report.innerText(), /\b0 findings\b/);
    assert.equal(await button("Repair missing pages").count(), 0);
    console.log(
      "PASS",
      fault,
      "one missing page repaired, five unaffected IDs preserved, six verified checksums.",
    );

    await page.evaluate(() => {
      localStorage.setItem(
        "vitrine-waiting-v1",
        JSON.stringify([
          {
            url: "https://example.org/comic/ash-chapter-1/",
            from: "1",
            to: "1",
          },
          {
            url: "https://example.org/comic/ash-chapter-2/",
            from: "2",
            to: "3",
          },
        ]),
      );
    });
    await page.reload();
    await page.getByRole("button", { name: /^Move first,/ }).click();
    await page.getByRole("button", { name: /Remove item 1, .*ash-chapter-2/ }).waitFor();
    await page.reload();
    const waiting = page.getByRole("region", { name: "Waiting imports" });
    await waiting.waitFor();
    assert.match(await waiting.innerText(), /ash-chapter-2[\s\S]*2 to 3[\s\S]*ash-chapter-1/);
    await page
      .getByRole("button", { name: /^Remove item / })
      .first()
      .click();
    await page.getByRole("button", { name: /^Remove item 2,/ }).waitFor({ state: "hidden" });
    await button("Resume queue").click();
    await waiting.waitFor({ state: "hidden" });
    await page.waitForFunction(() => localStorage.getItem("vitrine-waiting-v1") === "[]");
    await page.waitForFunction(() => document.body.textContent.includes("Import finished"));
    assert.equal(requests.length, 3);
    console.log("PASS queued ranges, reorder, reload and resume without duplicate image requests.");
    assert.deepEqual(errors, []);
    await page.close();
    console.log(
      "PASS",
      fault,
      "· persisted 4 saved / 1 held / 1 missing, fetched only the gap, restored all six.",
    );
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
