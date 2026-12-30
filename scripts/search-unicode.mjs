// VITRINE_BROWSER=chromium node scripts/search-unicode.mjs [--stress]
// Offline generated PDF and OCR layers. No imported files or model required.
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const bundle = await build({
  configFile: false,
  logLevel: "error",
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL("../src/lib/page-text-search.ts", import.meta.url)),
      name: "search",
      formats: ["iife"],
    },
  },
});
const size = process.argv.includes("--stress") ? 5000 : 32;
const browser = await launchFixtureBrowser();
try {
  const page = await browser.newPage({ offline: true });
  const result = Array.isArray(bundle) ? bundle[0] : bundle;
  await page.addScriptTag({ content: result.output[0].code });
  const report = await page.evaluate((size) => {
    const { indexPageText, pageMatcher } = window.search;
    const digest = "a".repeat(64);
    function index(texts, source = "ocr") {
      const boxes = texts.map((text) => ({ text, x: 0, y: 0, w: 1, h: 0.1 }));
      const data = indexPageText({ sourceDigest: digest, pageText: { source, digest, boxes } });
      if (!data) throw Error("Generated layer failed validation");
      return data;
    }
    const mixed = ["第", "二", "章 Café [1].", "東京 12B", "未", "来", "Page", "turn"];
    for (const source of ["pdf", "ocr"]) {
      const layer = index(mixed, source);
      const match = pageMatcher("第二章 cafe\u0301 [1]. 東京 12b 未来")(layer);
      if (
        match?.match !== mixed.slice(0, 6).join(" ") ||
        match.boxes.length !== 6 ||
        match.count !== 1
      )
        throw Error("Mixed-script match or highlight failed for " + source);
      for (const miss of ["第二章Café", "東京12B", "pageturn", ".*"]) {
        if (pageMatcher(miss)(layer)) throw Error("Unexpected boundary match for " + source);
      }
    }
    const context = index(["prefix𠮷" + "a".repeat(51) + "needle" + "b".repeat(51) + "𠮷suffix"]);
    const hit = pageMatcher("needle")(context);
    if (!hit?.before.startsWith("…𠮷") || !hit.after.endsWith("𠮷…"))
      throw Error("Incomplete supplementary character in context");

    function measure(text, term, perBox) {
      const layer = index(Array(size).fill(text));
      const start = performance.now();
      const match = pageMatcher(term)(layer);
      const ms = Math.round(performance.now() - start);
      const count = match?.count ?? 0;
      const boxes = match?.boxes.length ?? 0;
      if (count !== perBox * size || boxes !== (perBox ? size : 0))
        throw Error("Wrong number of hits or highlighted boxes");
      return { count, boxes, ms };
    }
    const long = "東".repeat(255) + "西";
    return {
      latin: measure("search Latin phrase. ".repeat(24), "search Latin", 24),
      japanese: measure("本日は晴れで す。".repeat(50), "本日は晴れです", 50),
      nearMiss: measure("東".repeat(512), long, 0),
      longHit: measure("東 ".repeat(255) + "西", long, 1),
    };
  }, size);
  console.log("PASS Unicode page search", JSON.stringify({ size, ...report }));
} finally {
  await browser.close();
}
