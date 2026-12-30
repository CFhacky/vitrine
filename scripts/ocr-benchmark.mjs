// Offline evaluation only. Requires npm ci, Chromium/Chrome and local Tesseract 5.
// node scripts/ocr-benchmark.mjs [--details] [--require-all] [--detect|--holdout]
// --detect compares pixel-only detection with supplied crops on the development set.
// --holdout measures only detection on the independently rendered test set.
// TESSDATA_PREFIX can point to a local tessdata directory. No network, cabinet,
// external image input or persistent index. Every illustration is drawn below.
// Use eng, fra, spa, jpn and jpn_vert data with DejaVu Sans and Noto Sans CJK JP
// to reproduce the full fixture. --details includes source hashes and native
// TSV word boxes translated to page coordinates. Missing packs are identified.
// Time includes data transfer, a cold CLI process and TSV parsing for each
// image or region. It excludes page rendering and the preselected crop step.
// The layout mode knows writing direction. Known regions also supply exact
// balloon locations and order, so this control cannot measure detection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { score, parseWords } from "./ocr-metrics.mjs";
import { detectBalloons } from "./ocr-balloon.mjs";
import { segmentPage, holdoutPage } from "./ocr-detect-pages.mjs";

const lines = {
  eng: ["The harbor lights", "We leave at dawn", "Find the blue map", "Look to the east"],
  fra: ["La marée monte", "Où est le bateau", "La clé du coffre", "Suis la lumière"],
  spa: ["Mañana al alba", "Busca el farol", "La brújula azul", "Se acerca la señal"],
  jpn: ["港の灯り", "夜明けの海", "青い地図", "東の空"],
  jpn_vert: ["月が昇る", "静かな夜", "小さな船", "風の音"],
};

function tesseract(args, input) {
  const run = spawnSync(process.env.TESSERACT || "tesseract", args, {
    input,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
    env: { ...process.env, OMP_THREAD_LIMIT: "1" },
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw Error(run.stderr || "Tesseract failed");
  return run.stdout.trim();
}

// Ground truth uses the rendered glyph ink bounds, not the balloon extents.
// Japanese lines are scored as complete phrases because OCR word boundaries
// differ by segmenter. The TSV retains each native word and its coordinates.
async function illustrate({ lang, lines, small }) {
  const c = document.createElement("canvas");
  c.width = 1200;
  c.height = 1600;
  const ctx = c.getContext("2d");
  const vertical = lang === "jpn_vert";
  const japanese = lang.startsWith("jpn");
  const truth = [],
    regions = [],
    balloons = [];
  ctx.fillStyle = "#f5ecda";
  ctx.fillRect(0, 0, c.width, c.height);
  // Two seascapes with a moon, cliffs, sails, reflections and visible gutters.
  for (const n of [0, 1]) {
    ctx.save();
    ctx.translate(30, 30 + n * 780);
    ctx.fillStyle = "#152535";
    ctx.fillRect(0, 0, 1140, 760);
    ctx.beginPath();
    ctx.rect(7, 7, 1126, 746);
    ctx.clip();
    const sky = ctx.createLinearGradient(0, 0, 0, 520);
    sky.addColorStop(0, n ? "#433859" : "#477390");
    sky.addColorStop(1, n ? "#e49363" : "#d3d9c8");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1140, 520);
    ctx.fillStyle = "#fff0c8";
    ctx.beginPath();
    ctx.arc(n ? 675 : 460, 220, 83, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = "#283b49";
    ctx.beginPath();
    ctx.moveTo(0, 245);
    for (let x = 0; x <= 1150; x += 25)
      ctx.lineTo(x, 458 + Math.sin(x / 73) * 33 - Math.max(0, Math.abs(560 - x) - 350) * 1.2);
    ctx.lineTo(1150, 540);
    ctx.lineTo(0, 540);
    ctx.fill();
    ctx.fillStyle = "#204965";
    ctx.fillRect(0, 510, 1140, 250);
    for (let i = 0; i < 90; i++) {
      ctx.fillStyle = i % 4 ? "#49758a" : "#e9cb89";
      ctx.fillRect((i * 61) % 1140, 520 + ((i * 43) % 226), 15 + (i % 7) * 17, 3);
    }
    ctx.translate(n ? 457 : 680, 542);
    ctx.fillStyle = "#171c30";
    ctx.beginPath();
    ctx.moveTo(-124, 0);
    ctx.lineTo(138, 0);
    ctx.lineTo(95, 35);
    ctx.lineTo(-96, 35);
    ctx.fill();
    ctx.fillRect(-3, -261, 7, 267);
    ctx.fillStyle = "#f5d39f";
    ctx.beginPath();
    ctx.moveTo(14, -244);
    ctx.lineTo(112, -21);
    ctx.lineTo(14, -21);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-12, -173);
    ctx.lineTo(-105, -21);
    ctx.lineTo(-12, -21);
    ctx.fill();
    ctx.restore();
  }
  function word(text, x, y) {
    const m = ctx.measureText(text);
    ctx.fillText(text, x, y);
    return [
      Math.round(x - m.actualBoundingBoxLeft),
      Math.round(y - m.actualBoundingBoxAscent),
      Math.round(x + m.actualBoundingBoxRight),
      Math.round(y + m.actualBoundingBoxDescent),
    ];
  }
  const size = small ? 20 : 40;
  const family = japanese
    ? '"Noto Sans CJK JP","Yu Gothic",sans-serif'
    : '"DejaVu Sans",Arial,sans-serif';
  ctx.font = (small && !japanese ? "italic " : "") + size + "px " + family;
  if (japanese) {
    const pixels = (text) => {
      const temp = document.createElement("canvas");
      const t = temp.getContext("2d");
      t.font = ctx.font;
      t.fillText(text, 5, 48);
      return temp.toDataURL();
    };
    if (pixels("東") === pixels("船"))
      throw Error("Missing Japanese font. Install a CJK font to evaluate Japanese.");
  }
  for (const [i, text] of lines.entries()) {
    const right = vertical ? i % 2 === 0 : i % 2 === 1;
    const x = right ? 900 : 300;
    const y = 30 + Math.floor(i / 2) * 780 + (vertical ? 370 : right ? 610 : 140);
    regions.push(vertical ? [x - 48, y - 172, 96, 344] : [x - 211, y - 42, 422, 84]);
    ctx.fillStyle = small ? "#dad8cd" : "#fff";
    ctx.strokeStyle = "#16202c";
    ctx.lineWidth = 5;
    ctx.beginPath();
    const w = vertical ? 85 : 252,
      h = vertical ? 235 : 91;
    balloons.push([x - w, y - h, x + w, y + h]);
    ctx.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = small ? "#666063" : "#101523";
    if (vertical) {
      const boxes = Array.from(text, (ch, j) =>
        word(ch, x - size / 2, y + (j - text.length / 2 + 0.9) * size * 1.18),
      );
      truth.push({
        text,
        box: [
          Math.min(...boxes.map((b) => b[0])),
          boxes[0][1],
          Math.max(...boxes.map((b) => b[2])),
          boxes.at(-1)[3],
        ],
      });
    } else {
      const width = ctx.measureText(text).width;
      if (width > 460) throw Error("Fixture text exceeds its speech balloon");
      let left = x - width / 2;
      for (const token of text.split(" ")) {
        truth.push({ text: token, box: word(token, left, y + size * 0.35) });
        left += ctx.measureText(token + " ").width;
      }
    }
  }
  const url = small ? c.toDataURL("image/jpeg", 0.45) : c.toDataURL();
  // Reopen the compressed image before slicing. Known balloon locations and
  // reading order are a separate control, never automatic detection results.
  const decoded = new Image();
  decoded.src = url;
  await decoded.decode();
  const crops = regions.map(([x, y, w, h]) => {
    const crop = document.createElement("canvas");
    crop.width = w;
    crop.height = h;
    crop.getContext("2d").drawImage(decoded, x, y, w, h, 0, 0, w, h);
    return { x, y, base64: crop.toDataURL().split(",")[1] };
  });
  return { base64: url.split(",")[1], truth, crops, balloons };
}

const installed = tesseract(["--list-langs"]).split(/\r?\n/).slice(1);
const missing = Object.keys(lines).filter((lang) => !installed.includes(lang));
if (process.argv.includes("--require-all") && missing.length)
  throw Error("Missing local Tesseract data: " + missing.join(", "));
assert.ok(
  installed.includes("eng"),
  "Install the English Tesseract language data for baseline comparison.",
);
const browser = await chromium.launch({ channel: process.env.VITRINE_BROWSER || "chrome" });
try {
  console.log(
    JSON.stringify({
      engine: tesseract(["--version"]).split("\n")[0],
      chromium: browser.version(),
      missing,
      threads: 1,
    }),
  );
  const page = await browser.newPage({ offline: true });
  const holdout = process.argv.includes("--holdout");
  const strategies = holdout ? ["detected"] : ["auto", "layout", "known-regions"];
  if (!holdout && process.argv.includes("--detect")) strategies.push("detected");
  const detector = await browser.newPage({ offline: true });
  await detector.addScriptTag({ content: "window.detectBalloons = " + detectBalloons.toString() });
  const results = [];
  for (const [lang, text] of Object.entries(lines)) {
    if (missing.includes(lang)) continue;
    for (const small of [false, true]) {
      const { base64, truth, crops, balloons } = await page.evaluate(
        holdout ? holdoutPage : illustrate,
        {
          lang,
          lines: text,
          small,
        },
      );
      const image = Buffer.from(base64, "base64");
      for (const strategy of strategies) {
        const vertical = lang === "jpn_vert";
        const psm = strategy === "auto" ? 3 : vertical ? 5 : strategy === "layout" ? 11 : 7;
        const start = performance.now();
        const detection =
          strategy === "detected"
            ? await detector.evaluate(
                segmentPage,
                "data:image/" + (small ? "jpeg" : "png") + ";base64," + base64,
              )
            : null;
        const regions = detection
          ? detection.crops
          : strategy === "known-regions"
            ? crops
            : [{ x: 0, y: 0, base64 }];
        const words = regions.flatMap(({ x, y, base64, vertical: column }, i) => {
          const mode = detection ? (column ? 5 : 7) : psm;
          const language =
            detection && lang.startsWith("jpn") ? (column ? "jpn_vert" : "jpn") : lang;
          if (!installed.includes(language))
            throw Error("Missing detected orientation data: " + language);
          const tsv = tesseract(
            [
              "stdin",
              "stdout",
              "-l",
              language,
              "--dpi",
              "150",
              "--psm",
              String(mode),
              "-c",
              "tessedit_create_tsv=1",
            ],
            Buffer.from(base64, "base64"),
          );
          return parseWords(tsv).map(({ box, line, ...row }) => ({
            ...row,
            line: i + "." + line,
            box: [box[0] + x, box[1] + y, box[2] + x, box[3] + y],
          }));
        });
        const ms = Math.round(performance.now() - start);
        const region = (box) => ({ text: "x", box });
        const result = {
          set: holdout ? "holdout" : "development",
          lang,
          sample: small ? "small-jpeg" : "clean-png",
          strategy,
          ...(detection
            ? {
                detectionMs: detection.detectionMs,
                expectedRegions: balloons.length,
                proposals: regions.length,
                matchedRegions: score(
                  balloons.map(region),
                  regions.map((r) => region(r.box)),
                ).located,
              }
            : { psm }),
          ms,
          ...score(truth, words, lang.startsWith("jpn")),
        };
        results.push(result);
        console.log(
          JSON.stringify(
            process.argv.includes("--details")
              ? {
                  ...result,
                  imageHash: createHash("sha256").update(image).digest("hex"),
                  truth,
                  words,
                  ...(detection
                    ? { balloons, boxes: regions.map(({ base64: _bytes, ...row }) => row) }
                    : {}),
                }
              : result,
          ),
        );
      }
    }
  }
  for (const strategy of strategies) {
    const rows = results.filter((row) => row.strategy === strategy);
    const total = (key, unit) =>
      rows.filter((row) => !unit || row.unit === unit).reduce((n, row) => n + row[key], 0);
    const times = rows.map((row) => row.ms).sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        summary: strategy,
        set: holdout ? "holdout" : "development",
        ...(strategy === "detected"
          ? {
              proposals: total("proposals"),
              matchedRegions: total("matchedRegions"),
              expectedRegions: total("expectedRegions"),
              meanDetectionMs: total("detectionMs") / rows.length,
            }
          : {}),
        pages: rows.length,
        medianMs: (times[times.length / 2 - 1] + times[times.length / 2]) / 2,
        cerPercent: Number(((100 * total("errors")) / total("chars")).toFixed(1)),
        wordsLocated: total("located", "word"),
        wordsExpected: total("expected", "word"),
        phrasesLocated: total("located", "phrase"),
        phrasesExpected: total("expected", "phrase"),
      }),
    );
  }
  assert.ok(
    results.some((r) => r.lang === "eng" && r.located > 0),
    "No English anchor found. Check the engine and fonts.",
  );
} finally {
  await browser.close();
}
