// Run from the repository root after npm ci: node scripts/metadata-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDialogWrap } from "./dialog-wrap.mjs";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".metadata-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(
    join(dir, "library.css"),
    '@import "../src/styles.css"; @source "../src";',
  );
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./entry.tsx"></script>',
  );
  await writeFile(
    join(dir, "entry.tsx"),
    `
    import "../src/styles.css";
    import {createRoot} from "react-dom/client";
    import {getCabinetSnapshot, pieceBlob, replaceDamagedImage, undoImageReplacement} from "../src/lib/cabinet-store";
    import {pageDigest} from "../src/lib/page-digest";
    window.toggleBlank = async (id) => {
      const page = getCabinetSnapshot().pieces.find(piece => piece.id === id);
      if (page.imageRevision) return undoImageReplacement(page);
      const blank = new File([pieceBlob("1-6-1")], "blank.png", {type:"image/png"});
      await replaceDamagedImage(page, await pageDigest(pieceBlob(id)), blank);
    };
    import {CabinetApp} from "../src/components/cabinet/app";
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async () => { throw new Error("Offline library test"); };
  `,
  );
  await build({
    root,
    build: {
      outDir: join(dir, "dist"),
      rollupOptions: { input: join(dir, "index.html") },
    },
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
  browser = await launchFixtureBrowser();
  const errors = [];
  async function freshCabinet() {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
    });
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    // WebKit routes local blob URLs too. Never abort the reader’s own images.
    await page.route(/^(?!blob:)/, (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(
          url.pathname === "/" ||
          /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)
        )
      )
        return route.abort();
      return route.fulfill({
        path: join(
          dir,
          "dist",
          url.pathname === "/"
            ? join(basename(dir), "index.html")
            : url.pathname,
        ),
      });
    });
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const p = await freshCabinet();
  await p.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 240;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      const names = ["Ash & Iron", "The Blue Orchard", "The Long Crossing"];
      // A missing primary must survive backup without being silently
      // replaced by another shelf that happens to exist in the library.
      localStorage.setItem("vitrine-series-meta-v1", JSON.stringify({
        s3: { alternateTitle: "", author: "", artist: "", tags: [], status: "",
          notes: "", arcs: [], editionOf: "missing-primary" },
      }));
      const rows = [];
      for (let s = 1; s <= names.length; s++) {
        for (let n = 1; n <= 8; n++)
          for (let j = 1; j <= 6; j++) {
            const id = [s, n, j].join("-");
            ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s - 1];
            ctx.fillRect(0, 0, 240, 360);
            ctx.fillStyle = "white";
            ctx.font = "16px serif";
            ctx.fillText(id, 20, 55);
            // Shift the same layout from page three of the first edition
            // to page two in the selected chapter of the second edition.
            if (id==="1-6-3" || (s===2 && n===4)) {
              const slot = id==="1-6-3" ? 2 : j;
              ctx.fillRect(20+((slot-1)%3)*68,80+Math.floor((slot-1)/3)*135,54,95);
            }
            if (id==="1-6-1") ctx.fillRect(0,0,240,360);
            const blob = await new Promise((r) => canvas.toBlob(r));
            // Different sources can have the same printed release number.
            const repeat = s === 2 && n === 8;
            const printed = repeat ? 7 : n;
            rows.push({
              id,
              shelfId: "s" + s,
              title: "Chapter " + printed + " image " + j,
              artist: "",
              notes: "",
              tags: [],
              sourcePage:
                "https://example.org/comic/book" + s + (repeat ? "-other" : "") + "-chapter-" + printed + "/",
              imageUrl: "https://example.org/" + s + "/" + n + "/" + j + ".png",
              host: "example.org",
              width: 240,
              height: 360,
              mime: "image/png",
              bytes: blob.size,
              blob,
              order: 100000 * n + j,
              savedAt: n * 100 + j,
            });
          }
      }
      const t = db.transaction(["shelves", "pieces"], "readwrite");
      names.forEach((name, index) =>
        t
          .objectStore("shelves")
          .put({ id: "s" + (index + 1), name, createdAt: index + 1 }),
      );
      rows.forEach((row) => t.objectStore("pieces").put(row));
      await new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  });
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  assert.equal(await p.locator(".vt-volume").count(), 3);

  const dbPages = () =>
    p.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("vitrine");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const request = db
            .transaction("pieces")
            .objectStore("pieces")
            .getAllKeys();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    });
  const before = await dbPages();
  await p.locator(".vt-volume").first().click();
  await button(p, "Series details").click();
  const modal = p.getByRole("dialog");
  const field = (name) => modal.getByLabel(name, { exact: true });
  const layout = async (width) => {
    await p.setViewportSize({ width, height: 700 });
    assert.ok(
      await modal.evaluate(
        (node) =>
          node.clientWidth >= node.scrollWidth &&
          node.getBoundingClientRect().left >= 0 &&
          node.getBoundingClientRect().right <= window.innerWidth &&
          node.getBoundingClientRect().bottom <= window.innerHeight,
      ),
      "Overflow at " + width,
    );
  };
  await field("Alternate title").fill("Ironblade");
  await field("Edition label").fill("Colour hardcover");
  await field("Alternate edition of").selectOption("s2");
  await field("Author").fill("Lucia Alvarez");
  await field("Artist").fill("Indigo Chen");
  await field("Tags").fill("Swordplay, #Drama, swordplay");
  await field("Publication status").selectOption("On hiatus");
  await field("Series notes").fill("Illustrated gazetteer");
  await layout(1280);
  await layout(320);
  await button(p, "Story arcs (0)").click();
  await button(p, "Add arc").click();
  await field("Arc name").fill("Harbour Siege");
  await button(p, "Save details").click();
  await modal
    .getByRole("alert")
    .filter({ hasText: /at least one chapter/ })
    .waitFor();
  await field("From").selectOption({ label: "Chapter 2" });
  await field("Through").selectOption({ label: "Chapter 4" });
  await button(p, "Add range").click();
  await field("Chapter 3").uncheck();
  await layout(320);
  await button(p, "Add arc").click();
  await field("Arc name").fill("Aftermath");
  await field("Find chapter").fill("Chapter 4");
  await field("Chapter 4").check();
  await field("Find chapter").fill("");
  await field("Chapter 6").check();
  await layout(1280);
  await button(p, "Save details").click();
  await modal.waitFor({ state: "hidden" });
  await p.reload();
  const search = p.locator("#search");
  await p.setViewportSize({ width: 320, height: 240 });
  await p.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  const primary = p.locator('[data-library-anchor="cover-s2"]');
  const heading = p.getByRole("heading", { name: "The Blue Orchard", exact: true });
  const atStart = target => target.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.top >= -1 && box.top + Math.min(box.height, innerHeight / 2) <= innerHeight + 1;
  });
  const visibleHeading = async () => {
    assert(await heading.evaluate(el => el === document.activeElement));
    assert(await atStart(heading), "Series heading is outside the viewport");
  };
  await primary.waitFor();
  assert(await p.locator(".vt-feature-copy").evaluate(el => el.scrollWidth <= el.clientWidth));
  await primary.press("Enter");
  await visibleHeading();
  await search.fill("edition:hardcover");
  await search.clear();
  assert(await search.evaluate(el => el === document.activeElement), "Clearing filters must keep focus");
  await search.fill("edition:hardcover");
  const editions = p.getByRole("navigation", { name: "Other editions" });
  const alternate = editions.getByRole("button", { name: /^The Blue Orchard/ });
  await alternate.evaluate(el => el.append(" · " + "ExtendedAnniversaryEdition".repeat(4)));
  await alternate.focus();
  assert(await atStart(alternate), "A long edition title must start in view");
  await p.keyboard.press("Enter");
  // Opening the same primary from filtered results leaves the shelf id unchanged.
  await visibleHeading();
  assert.equal(await search.inputValue(), "");
  await button(p, "All series").press("Enter");
  assert(await primary.evaluate(el => el === document.activeElement));
  assert(await atStart(primary.locator("strong")), "Return must reveal the title on a tall cover");
  await p.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
    document.body.style.removeProperty("font-size");
  });
  await p.setViewportSize({ width: 1280, height: 700 });
  console.log("PASS 200% keyboard focus on covers and same-shelf edition links after filtering.");
  for (const term of [
    "title:ironblade",
    "edition:hardcover",
    "author:lucia",
    "artist:chen",
    "#Drama",
    "status:hiatus",
    "notes:gazetteer",
    "alvarez",
  ]) {
    await search.fill(term);
    await p.locator(".vt-series").first().waitFor();
    assert.equal(await p.locator(".vt-series").count(), 1, term);
    assert.equal(await p.locator(".vt-chapter").count(), 8, term);
  }
  assert.equal(await p.locator(".vm-tag").count(), 2);
  const labels = () => p.locator(".vt-chapter .truncate").allTextContents();
  await search.fill("arc:harbour");
  assert.deepEqual(await labels(), ["Chapter 2", "Chapter 4"]);
  await search.fill("Aftermath");
  assert.deepEqual(await labels(), ["Chapter 4", "Chapter 6"]);
  await p.locator(".vm-links summary").filter({ hasText: "Aftermath" }).click();
  await button(p, "Chapter 6").click();
  await p.locator(".vr h2").filter({ hasText: "Chapter 6" }).waitFor();
  await p.getByText("1 of 6", { exact: true }).waitFor();
  await button(p, "Library").click();
  await button(p, "Series details").click();
  await button(p, "Story arcs (2)").click();
  assert.equal(
    await modal.getByRole("checkbox").count(),
    8,
    "Filtered search must not hide chapters from the editor",
  );
  await field("Arc name").fill("Harbour Watch");
  await field("Choose story arc").selectOption({ label: "Aftermath" });
  p.once("dialog", (dialog) => dialog.accept());
  await button(p, "Remove arc").click();
  await button(p, "Save details").click();
  await search.fill("arc:harbour watch");
  assert.deepEqual(await labels(), ["Chapter 2", "Chapter 4"]);
  await search.fill("arc:aftermath");
  assert.equal(await p.locator(".vt-chapter").count(), 0);
  assert.deepEqual(await dbPages(), before);
  console.log(
    "PASS responsive series metadata and search, persistent overlapping arcs, chapter selection and reading, rename, safe arc removal.",
  );

  const preferences = (page) =>
    page.evaluate(() => localStorage.getItem("vitrine-series-meta-v1"));
  const expected = await preferences(p);
  assert.ok(expected);
  // A mixed-generation project can contain a legacy key and an anchored
  // reference that now point to the same chapter. Another edition shares
  // these printed labels. Neither a key nor a label can resolve this safely.
  const [second, fourth] = JSON.parse(expected).s1.arcs[0].chapters;
  const order = [6, 5, 4, 3, 2, 1].map((number) => "1-2-" + number);
  const ambiguous = [
    {
      id: "mixed",
      shelfId: "s1",
      title: "Transferred order",
      items: [
        { key: second.key, label: second.label, pageOrder: order },
        { ...fourth, anchor: second.anchor },
      ],
    },
  ];
  await p.evaluate(
    (data) => localStorage.setItem("vitrine-studio-v1", JSON.stringify(data)),
    ambiguous,
  );
  await button(p, "Cabinet backup").click();
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Download backup").click(),
  ]);
  const backup = join(dir, "metadata.vitrine");
  await download.saveAs(backup);
  const restored = await freshCabinet();
  assert.equal(await preferences(restored), null);
  await button(restored, "Cabinet backup").click();
  await restored.locator("input[accept='.vitrine']").setInputFiles(backup);
  await restored.getByText(/Verified 144 pages/).waitFor();
  await button(restored, "Restore into empty cabinet").click();
  await restored.locator(".vt-volume").first().waitFor();
  assert.equal(await preferences(restored), expected);
  const readVolumes = () =>
    restored.evaluate(() =>
      JSON.parse(localStorage.getItem("vitrine-studio-v1")),
    );
  await button(restored, "Studio").click();
  await restored
    .getByRole("alert")
    .filter({ hasText: "Check 2 missing chapters" })
    .waitFor();
  assert.deepEqual(await readVolumes(), ambiguous);
  for (const name of ["Save files", "Export PDF"])
    assert.ok(await button(restored, name).isDisabled());
  const relink = restored.getByLabel("Relink Chapter 4");
  assert.equal(await relink.inputValue(), "");
  assert.ok(
    await relink.getByRole("option", { name: /Chapter 2 ·/ }).isDisabled(),
  );
  await relink.selectOption(fourth.key);
  for (const name of ["Save files", "Export PDF"])
    assert.ok(await button(restored, name).isEnabled());
  assert.deepEqual(
    await readVolumes(),
    ambiguous,
    "Relinking must not rewrite a saved project before Save",
  );
  await button(restored, "Save volume").click();
  assert.deepEqual((await readVolumes())[0].items, [
    { ...second, pageOrder: order },
    fourth,
  ]);
  await button(restored, "Close Studio").click();
  console.log(
    "PASS ambiguous legacy Studio references across backup, blocked exports, explicit same-edition relink and preserved custom order.",
  );
  await restored.locator("#search").fill("title:The Long Crossing");
  await restored.getByText("Primary edition unavailable", { exact: true }).waitFor();
  assert.equal(await button(restored, "Compare editions").count(), 0);
  assert.equal(JSON.parse(await preferences(restored)).s3.editionOf, "missing-primary");
  console.log("PASS missing primary edition retained after restore without an invented comparison.");
  await restored.locator("#search").fill("arc:harbour watch");
  assert.deepEqual(
    await restored.locator(".vt-chapter .truncate").allTextContents(),
    ["Chapter 2", "Chapter 4"],
  );
  const family = restored.getByRole("navigation",{name:"Other editions"});
  const history = () => restored.evaluate(() => localStorage.getItem("vitrine-progress"));
  const beforeComparison = await history();
  await button(family, "Compare editions").click();
  const pair = restored.getByRole("dialog", { name: "Compare editions" });
  const choose = (name, value) => pair.getByLabel(name, { exact: true }).selectOption(value);
  await pair.waitFor();
  assert.equal(await button(pair, "Previous pair").isDisabled(), true);
  const rightImage = pair.getByRole("img").last();
  await choose("Second chapter", { index: 6 });
  const prior = await rightImage.getAttribute("src");
  assert.equal(await rightImage.getAttribute("alt"), "The Blue Orchard, Chapter 7 (item 7 of 8), page 1");
  await choose("Second chapter", { index: 7 });
  assert.notEqual(await rightImage.getAttribute("src"), prior);
  assert.equal(await rightImage.getAttribute("alt"), "The Blue Orchard, Chapter 7 (item 8 of 8), page 1");
  await pair.getByText("First page 1 · Second page 1 (item 8 of 8)").waitFor();
  console.log("PASS distinct images and accessible release positions for repeated chapter labels.");
  // A gallery search filters to two chapters, but all chapters remain available here.
  await choose("First chapter", { index: 5 });
  await choose("Second chapter", { index: 3 });
  await choose("Second page", "2");
  await button(pair, "Next pair").click();
  const pairImages = pair.getByRole("img");
  assert.deepEqual(await pairImages.evaluateAll(images => images.map(image => image.alt)), [
    "Ash & Iron · Colour hardcover, Chapter 6, page 2",
    "The Blue Orchard, Chapter 4, page 4",
  ]);
  const colors = await pairImages.evaluateAll(async images => Promise.all(images.map(async image => {
    await image.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    return Array.from(context.getImageData(2, 2, 1, 1).data);
  })));
  assert.deepEqual(colors, [[181, 48, 29, 255], [31, 97, 130, 255]]);
  const nextPair = button(pair, "Next pair");
  const previousPair = button(pair, "Previous pair");
  const focused = locator => locator.evaluate(el => el === document.activeElement);
  await nextPair.press("Enter");
  assert.ok(await focused(nextPair));
  await restored.keyboard.press("Enter");
  assert.equal(await nextPair.isDisabled(), true);
  assert.ok(await focused(previousPair), "Lost keyboard focus at the last pair");
  await restored.keyboard.press("Space");
  await pair.getByText("First page 3 · Second page 5").waitFor();
  for (const width of [320, 768, 1280]) {
    await restored.setViewportSize({ width, height: 700 });
    const positions = () => pairImages.evaluateAll(images => images.map(image => {
      const rect = image.getBoundingClientRect();
      return [rect.left, rect.right, rect.top, rect.bottom];
    }));
    const [a,b] = await positions();
    assert.ok(a[1] <= b[0] && a[3] > a[2], "Both editions must be visible side by side.");
    await pair.getByLabel("Overlay pages").check();
    const slider = pair.getByRole("slider");
    await slider.focus();
    await slider.press("Home");
    assert.equal(await pairImages.last().evaluate(el => el.style.opacity), "0");
    await slider.press("ArrowRight");
    assert.equal(await slider.getAttribute("aria-valuetext"), "5%");
    assert.equal(await pairImages.last().evaluate(el => el.style.opacity), "0.05");
    const [first,second] = await positions();
    assert.deepEqual(first, second);
    assert.equal(await pair.evaluate(el => el.scrollWidth <= el.clientWidth), true, "Overflow at " + width);
    await pair.getByLabel("Overlay pages").uncheck();
  }
  // Enlarge both inherited text and rem units. Keep the selectors
  // readable while preserving the two-up image comparison.
  const enlargeText = large => restored.evaluate(large => {
    document.documentElement.style.fontSize = large ? "200%" : "";
    document.body.style.fontSize = large ? "1rem" : "";
  }, large);
  await enlargeText(true);
  for (const [width, height] of [[320, 240], [375, 240], [320, 480], [568, 320]]) {
    await restored.setViewportSize({ width, height });
    const close = button(pair, "Close comparison");
    const pages = pair.getByRole("group", { name: "Compared pages" });
    await checkDialogWrap(restored, close, pages);
    if (height === 240) {
      const overlay = pair.getByLabel("Overlay pages");
      await overlay.press("Space");
      const range = pair.getByRole("slider", { name: "Second opacity", exact: true });
      await range.press("Home");
      assert.equal(await range.getAttribute("aria-valuetext"), "0%");
      const bounds = () => range.evaluate(el => el.getBoundingClientRect().toJSON());
      const start = await bounds();
      assert(start.width >= 128 && start.height >= 44 && start.top >= 0 && start.bottom <= height);
      await restored.keyboard.press("End");
      assert.equal(await range.getAttribute("aria-valuetext"), "100%");
      assert.deepEqual(await bounds(), start, "Opacity changed the keyboard target");
      assert(await focused(range));
      await checkDialogWrap(restored, close, pages);
      await overlay.press("Space");
    }
    const edition = pair.getByLabel("Second edition", { exact: true });
    await edition.focus();
    assert.ok(await focused(edition));
    assert(await edition.evaluate(el => {
      const title = el.closest("fieldset").querySelector("legend");
      return title.innerText.includes(el.selectedOptions[0].text) && title.scrollWidth <= title.clientWidth;
    }), "The complete selected edition title should wrap outside the native picker");
    assert.ok(await pair.evaluate(el => {
      const styles = getComputedStyle(el);
      const available = el.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
      return el.clientWidth >= el.scrollWidth && [...el.querySelectorAll("select")].every(select =>
        select.getBoundingClientRect().width >= available - 1);
    }), "Comparison controls need the full width at 200% text, " + width + "px");
    assert.ok(await pairImages.evaluateAll(([a,b]) =>
      a.getBoundingClientRect().right <= b.getBoundingClientRect().left));
  }
  await enlargeText(false);
  console.log("PASS full-width keyboard selectors and paired images at 200% text in portrait and landscape.");
  const find=button(pair,"Find similar pages");
  await restored.setViewportSize({width:320,height:700});
  // Hold one real image decode so Cancel can be exercised without a timing race.
  const holdLookup = async () => {
    await restored.evaluate(() => {
      const decode = window.createImageBitmap;
      delete window.releaseBitmap;
      window.createImageBitmap = async (...args) => {
        window.createImageBitmap = decode;
        const bitmap = await decode(...args);
        window.lookupBitmap = bitmap;
        await new Promise(resolve => { window.releaseBitmap = resolve; });
        return bitmap;
      };
    });
    await find.press("Enter");
    await restored.waitForFunction(() => typeof window.releaseBitmap === "function");
  };
  const releaseLookup = async () => {
    await restored.evaluate(() => window.releaseBitmap());
    await restored.waitForFunction(() => window.lookupBitmap.width === 0);
  };
  await holdLookup();
  await pair.getByText(/^Checking page layouts on this device… 0 of [1-9]/).waitFor();
  await button(pair,"Cancel search").click();
  await releaseLookup();
  await pair.getByText("Comparison cancelled.").waitFor();
  assert.equal(await pair.getByLabel("Second page").inputValue(),"4");
  await find.click();
  const matches=pair.getByRole("group",{name:"Suggested pages in the second edition"});
  await matches.waitFor();
  const rank=matches.getByRole("button",{name:/^Page [0-9]+ · distance/});
  assert.equal(await rank.count(),5);
  assert.match(await rank.first().textContent(),/^Page 2 · distance/);
  assert.equal(await pair.getByLabel("Second page").inputValue(),"4");
  await restored.setViewportSize({width:320,height:480});
  await rank.first().press("Enter");
  assert.equal(await pair.getByLabel("Second page").inputValue(),"1");
  assert.equal(await rank.first().getAttribute("aria-pressed"),"true");
  assert.equal(await pair.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  const preview = pair.getByRole("group", { name: "Compared pages" });
  await preview.waitFor();
  async function checkPreview(action) {
    assert.ok(await preview.evaluate(async el => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = el.getBoundingClientRect();
      return el === document.activeElement && rect.top >= -1 && rect.bottom <= innerHeight + 1;
    }), "Compared images must remain focused and in view after " + action);
  }
  await checkPreview("choosing a suggestion");
  await restored.keyboard.press("Shift+Tab");
  assert.ok(await focused(button(pair,"Hide suggestions")));
  await restored.keyboard.press("Enter");
  assert.equal(await find.evaluate(el=>el===document.activeElement),true);
  await restored.setViewportSize({width:320,height:700});
  // Repeat the same search without leaving the open comparison. Only
  // the query needs another bitmap while the chapter is unchanged.
  await restored.evaluate(() => {
    const decode = window.createImageBitmap;
    window.comparisonDecodes = 0;
    window.createImageBitmap = (...args) => {
      window.comparisonDecodes++;
      return decode(...args);
    };
    window.finishComparisonProbe = () => {
      window.createImageBitmap = decode;
      return window.comparisonDecodes;
    };
  });
  await find.click();
  await matches.waitFor();
  assert.equal(await restored.evaluate(() => window.finishComparisonProbe()), 1);
  // Repair the best match while results are visible. IDs and dimensions
  // stay unchanged. Undo during a held decode must also drop that search.
  const repair = id => restored.evaluate(id => window.toggleBlank(id), id);
  await repair("2-4-2");
  await matches.waitFor({state:"hidden"});
  await find.click();
  await matches.waitFor();
  assert.equal(await matches.getByRole("button", {name:/^Page 2 · distance/}).count(),0);
  await holdLookup();
  await repair("2-4-2");
  await find.waitFor();
  await releaseLookup();
  assert.equal(await matches.count(),0);
  await find.click();
  await matches.waitFor();
  assert.match(await rank.first().textContent(),/^Page 2 · distance/);
  await repair("1-6-3");
  await matches.waitFor({state:"hidden"});
  await find.click();
  await pair.getByText("Choose a more detailed page to compare.").waitFor();
  await repair("1-6-3");
  await find.click();
  await matches.waitFor();
  assert.match(await rank.first().textContent(),/^Page 2 · distance/);
  console.log("PASS same-ID repairs and undo cleared stale suggestions and interrupted a pending match.");
  await enlargeText(true);
  await restored.setViewportSize({ width: 320, height: 240 });
  await rank.first().press("Enter");
  await checkPreview("a suggestion at 200% text");
  await restored.keyboard.press("ArrowRight");
  await matches.waitFor({ state: "hidden" });
  await checkPreview("turning both pages and clearing suggestions");
  for (const [width, height] of [[568, 320], [320, 240]]) {
    await restored.setViewportSize({ width, height });
    await checkPreview("resizing to " + width + " × " + height);
  }
  await enlargeText(false);
  await checkPreview("resetting text size");
  await restored.setViewportSize({ width: 320, height: 700 });
  console.log("PASS comparison preview after keyboard turns, rotation and text zoom.");
  await choose("Second chapter",{index:2});
  await matches.waitFor({state:"hidden"});
  await choose("First page","0");
  await find.click();
  await pair.getByText("Choose a more detailed page to compare.").waitFor();
  assert.equal(await matches.count(),0);
  await preview.focus();
  await restored.keyboard.press("ArrowLeft");
  await pair.getByText("First page 1 · Second page 1").waitFor();
  await restored.keyboard.press("ArrowRight");
  await pair.getByText("First page 2 · Second page 2").waitFor();
  assert.ok(await focused(preview));
  await previousPair.press("Enter");
  assert.ok(await focused(nextPair), "Lost keyboard focus at the first pair");
  console.log("PASS compared page keyboard boundaries and 320 × 480 suggestion preview focus.");
  await restored.keyboard.press("Escape");
  await pair.waitFor({state:"hidden"});
  await restored.waitForFunction(()=>document.activeElement?.textContent === "Compare editions");
  assert.equal(await history(), beforeComparison);
  assert.equal(await preferences(restored), expected);
  console.log("PASS visual cancellation, chapter-local ranking, blank-page rejection, manual edition alignment, page offsets, synchronized turns, blend geometry and keyboard opacity at three widths after transfer.");
  // Close during a real pending decode and reopen before it resolves.
  // The abandoned search must not steal focus or change the new selection.
  await restored.keyboard.press("Enter");
  await pair.waitFor();
  await choose("First chapter", { index: 5 });
  await choose("First page", "3");
  await choose("Second chapter", { index: 3 });
  await holdLookup();
  await button(pair, "Close comparison").press("Enter");
  await pair.waitFor({ state: "hidden" });
  await restored.waitForFunction(() => document.activeElement?.textContent === "Compare editions");
  await restored.keyboard.press("Space");
  await pair.waitFor();
  const firstPicker = pair.getByLabel("First page", { exact: true });
  await firstPicker.focus();
  await releaseLookup();
  assert.ok(await focused(firstPicker));
  assert.equal(await firstPicker.inputValue(), "0");
  assert.equal(await matches.count(), 0);
  await restored.keyboard.press("Escape");
  await pair.waitFor({ state: "hidden" });
  await restored.waitForFunction(() => document.activeElement?.textContent === "Compare editions");
  assert.equal(await history(), beforeComparison);
  assert.equal(await restored.locator("#search").inputValue(), "arc:harbour watch");
  console.log("PASS pending comparison exit, keyboard reopen, isolated focus and preserved gallery filter.");
  await button(family,"The Blue Orchard").click();
  assert.equal(await restored.locator(".vt-chapter").count(),8);
  await button(restored,"Series details").click();
  assert.equal(await restored.getByLabel("Alternate edition of").isDisabled(),true);
  await button(restored,"Cancel").click();
  await button(family,"Ash & Iron · Colour hardcover").click();
  assert.equal(await restored.locator(".vt-chapter").count(),8);
  await button(restored,"Series details").click();
  await restored.getByLabel("Alternate edition of").selectOption("");
  await button(restored,"Save details").click();
  await restored.getByRole("dialog").waitFor({state:"hidden"});
  assert.equal(await family.count(),0);
  assert.equal(await restored.locator(".vt-chapter").count(),8);
  assert.deepEqual(errors, []);
  console.log(
    "PASS series metadata, edition search, separate shelves, arc membership, restored links and safe unlink.",
  );
  const current = JSON.parse(await preferences(restored));
  const originalRefs = current.s1.arcs[0].chapters;
  assert.deepEqual(originalRefs.map(ch=>ch.referenceVersion), [2,2]);
  assert.deepEqual(originalRefs.map(ch=>ch.anchor), ["1-2-1","1-4-1"]);
  const legacy = structuredClone(current);
  legacy.s1.arcs[0].chapters = originalRefs.map(({key,label})=>({key,label}));
  legacy.s1.arcs[0].chapters[1].key = "removed-release";
  const replaceRefs = async records => {
    await restored.evaluate(data=>localStorage.setItem("vitrine-series-meta-v1",JSON.stringify(data)),records);
    await restored.reload();
    await restored.locator("#search").fill("arc:harbour watch");
  };
  await replaceRefs(legacy);
  const results = restored.locator(".vt-chapter .truncate");
  assert.deepEqual(await results.allTextContents(),["Chapter 2"]);
  assert.deepEqual(JSON.parse(await preferences(restored)),legacy);
  await button(restored,"Series details").click();
  await button(restored,"Story arcs (1)").click();
  await button(restored,"Update saved references (1)").click();
  const missing = restored.getByLabel("Relink Chapter 4");
  assert.equal(await missing.inputValue(),"");
  await missing.selectOption({index:4});
  await button(restored,"Save details").click();
  await restored.getByRole("dialog").waitFor({state:"hidden"});
  const upgraded = JSON.parse(await preferences(restored));
  assert.deepEqual(upgraded.s1.arcs[0].chapters,originalRefs);
  upgraded.s1.arcs[0].chapters[0].key = "renumbered-release";
  await replaceRefs(upgraded);
  assert.deepEqual(await results.allTextContents(),["Chapter 2","Chapter 4"]);
  assert.deepEqual(errors,[]);
  console.log("PASS legacy arc upgrade, explicit missing chapter relink and anchored search after chapter key change.");

  const setVolumes = async volumes => {
    await restored.evaluate(data=>localStorage.setItem("vitrine-studio-v1", JSON.stringify(data)),volumes);
    await restored.reload();
    await button(restored,"Studio").click();
  };
  const oldVolume = {id:"legacy",shelfId:"s1",title:"Old order",items:[
    {key:originalRefs[0].key,label:"Chapter 2",pageOrder:order},
    {key:"unknown",label:"Chapter 4"}
  ]};
  await restored.setViewportSize({width:320,height:700});
  await setVolumes([oldVolume]);
  assert.deepEqual(await readVolumes(),[oldVolume]);
  assert.equal(await button(restored,"Export PDF").isDisabled(),true);
  await restored.getByLabel("Relink Chapter 4").selectOption({index:4});
  assert.ok(await restored.locator(".vs-window").evaluate(el=>el.scrollWidth<=el.clientWidth));
  assert.equal(await button(restored,"Export PDF").isEnabled(),true);
  await button(restored,"Save volume").click();
  const migrated = await readVolumes();
  assert.deepEqual(migrated[0].items.map(item=>item.anchor),["1-2-1","1-4-1"]);
  assert.deepEqual(migrated[0].items[0].pageOrder,order);
  migrated[0].items[0].key = "former chapter key";
  await setVolumes(migrated);
  await restored.getByText(/Save volume to update 1 chapter/).waitFor();
  assert.equal(await button(restored,"Export PDF").isEnabled(),true);
  await button(restored,"Save volume").click();
  const saved = (await readVolumes())[0].items;
  assert.equal(saved[0].key,originalRefs[0].key);
  assert.deepEqual(saved[0].pageOrder,order);
  assert.deepEqual(errors,[]);
  console.log("PASS legacy volume relink at 320px, blocked export, versioned chapter refresh and retained page order.");

  await p.evaluate(() => {
    localStorage.setItem("vitrine-notebook-v1", JSON.stringify([{
      id: "2-4-2", series: "The Blue Orchard", chapter: "Chapter 4", page: 2,
      changed: "2026-01-01", text: "Second colour plate", tags: ["Art"],
    }]));
  });
  await p.setViewportSize({ width: 320, height: 480 });
  await p.reload();
  await button(p, "Resume").click();
  const notebook = button(p, "Notebook");
  await notebook.press("Enter");
  const draft = p.getByLabel("Page note");
  await draft.fill("Keep this draft");
  p.once("dialog", dialog => dialog.dismiss());
  await p.keyboard.press("Escape");
  assert.equal(await draft.inputValue(), "Keep this draft");
  assert.ok(await focused(draft));
  p.once("dialog", dialog => dialog.accept());
  await p.keyboard.press("Escape");
  await p.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Notebook");
  await p.keyboard.press("Enter");
  await p.locator(".vn-entry").filter({ hasText: "Second colour plate" }).press("Enter");
  await p.locator(".vr h2").filter({hasText: /The Blue Orchard.*Chapter 4/}).waitFor();
  await p.getByText("2 of 6", { exact: true }).waitFor();
  await p.waitForFunction(() => document.activeElement?.classList.contains("vr-stage"));
  await p.keyboard.press("ArrowDown");
  await p.getByText("3 of 6", { exact: true }).waitFor();
  console.log("PASS draft cancellation, notebook focus return and cross-edition keyboard navigation.");
  assert.deepEqual(errors, []);
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
