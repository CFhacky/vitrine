// node scripts/ocr-spacing.mjs [--check] [--details]
// Offline synthetic region test, no recognition or external images.
// Requires npm ci with PDF.js's optional canvas dependency and local fonts
// Lato, Noto Serif and Noto Sans CJK JP. Font versions can affect rendering.
// On Linux with Node 24.24 and canvas 1.2.1, 47dfc87 located 150 of 156
// regions (missed six spaced ellipses) and made 30 extra proposals. The
// spacing-only filter lost 50 more regions. The revised filter retained
// all 150 and made 12 extra proposals. Repeated solid grids reduced this
// to one on Node 22.16. This set informed both revisions.
import assert from "node:assert/strict";
import { detectBalloons } from "./ocr-balloon.mjs";
import { score } from "./ocr-metrics.mjs";

const { createCanvas, loadImage, GlobalFonts } = await import("@napi-rs/canvas").catch((cause) => {
  throw new Error("This benchmark requires npm ci with optional dependencies enabled.", { cause });
});
for (const face of ["Lato", "Noto Serif", "Noto Sans CJK JP"])
  if (!GlobalFonts.has(face)) throw Error("Missing benchmark font: " + face);

// Each case specifies its class, text, extra gap in em, and optional
// vertical direction. The bar separates glyphs or words for drawing.
// Negative controls specify the spacing of objects in pixels instead.
const cases = [
  ["ordinary", "Hold the line", 0],
  ["ordinary", "Café de nuit", 0],
  ["ordinary", "¡Dime más!", 0],
  ["ordinary", "¿Qué pasó?", 0],
  ["ordinary", "森の灯台", 0],
  ["ordinary", "石の橋", 0.27, true],
  ["ordinary", "川の流れ", 0.27, true],
  ["one-break", "WAIT|NO", 2.5],
  ["one-break", "Ha!|Ha!", 3.5],
  ["one-break", "風|音", 3.5, true],
  ["separated-words", "FIND|MY|HAT", 1.55],
  ["separated-words", "BAM|POW|BAM", 1.85],
  ["separated-words", "NO|NO|NO", 1.5],
  ["separated-words", "OH|MY|OH", 1.9],
  ["tracked", "S|O|S", 0.75],
  ["tracked", "S|O|S", 1.2],
  ["tracked", "S|O|S", 2.1],
  ["tracked", "H|E|L|P", 1.3],
  ["tracked", "R|U|N", 1.45],
  ["tracked", "星|と|月", 1.2, true],
  ["tracked", "空|の|色", 1.85, true],
  ["tracked", "音|音|音", 0.65, true],
  ["symbols", "!|!|!", 1.25],
  ["symbols", "?|?|?", 1.9],
  ["symbols", "一|二|三", 1.25, true],
  ["symbols", "…|…|…", 1.2],
  ["negative", "open grille", 22],
  ["negative", "timber sleepers", 41],
  ["negative", "lamp row", 65],
  ["negative", "panel lights", 47, true],
  ["negative", "alternating panes", 58, true],
  ["negative", "blank sign", 0],
];
const themes = [
  ["coral", "Lato", "#fffdf2", "#3a2938", 24],
  ["charcoal", "Noto Serif", "#1f2631", "#fffdec", 21],
  ["cream", "Lato", "#f3f1e8", "#342b25", 26],
];
const canvas = createCanvas(420, 360),
  c = canvas.getContext("2d");
const tile = createCanvas(420, 360),
  draw = tile.getContext("2d");
function render([kind, text, em, vertical = false], [theme, face, paper, ink, size]) {
  if (theme === "coral") {
    const g = c.createLinearGradient(0, 0, 420, 360);
    g.addColorStop(0, "#c17c66");
    g.addColorStop(1, "#81516a");
    c.fillStyle = g;
    c.fillRect(0, 0, 420, 360);
    c.fillStyle = "#b67783";
    for (let i = -360; i < 420; i += 55) {
      c.beginPath();
      c.moveTo(i, 0);
      c.lineTo(i + 360, 360);
      c.lineTo(i + 375, 360);
      c.lineTo(i + 15, 0);
      c.fill();
    }
  } else if (theme === "charcoal") {
    c.fillStyle = "#192631";
    c.fillRect(0, 0, 420, 360);
    c.fillStyle = "#607999";
    for (let i = 0; i < 420; i += 36) c.fillRect(i, 0, 6, 360);
    for (let j = 0; j < 360; j += 49) c.fillRect(0, j, 420, 8);
  } else {
    c.fillStyle = "#e6ddb9";
    c.fillRect(0, 0, 420, 360);
    c.fillStyle = "#908776";
    for (let i = 0; i < 420; i += 11) for (let j = 0; j < 360; j += 11) c.fillRect(i, j, 3, 3);
  }
  const tokens = text.split("|");
  c.font =
    "bold " + size + 'px "' + (/\p{Script=Han}/u.test(text) ? "Noto Sans CJK JP" : face) + '"';
  c.textBaseline = "middle";
  const advance = tokens.map((t) => (vertical ? size : c.measureText(t).width));
  const length =
    kind === "negative"
      ? 256
      : advance.reduce((a, b) => a + b, 0) + size * em * (tokens.length - 1);
  const w = Math.round(vertical ? size * 3.15 : length + size * 2.1);
  const h = Math.round(vertical ? length + size * 2.1 : size * 3.15);
  if (w > 390 || h > 340) throw Error("Fixture exceeds the canvas. Check the installed fonts.");
  const x = Math.round(210 - w / 2),
    y = Math.round(180 - h / 2);
  c.fillStyle = paper;
  c.lineWidth = 5;
  c.strokeStyle = ink;
  c.beginPath();
  c.roundRect(x, y, w, h, theme === "cream" ? 26 : 6);
  c.fill();
  c.stroke();
  c.fillStyle = ink;
  if (kind === "negative") {
    if (!em) return [];
    for (let d = 0, i = 0; d < 240; i++, d += em) {
      if (vertical) {
        c.fillRect(190, 60 + d, 13, 13);
        if (text === "panel lights" || i % 2) c.fillRect(212, 60 + d, 13, 13);
      } else c.fillRect(90 + d, 168, 11, text === "timber sleepers" ? 28 : 18);
    }
    return [];
  }
  let cursor = (vertical ? 180 : 210) - length / 2;
  c.textAlign = vertical ? "center" : "left";
  for (const [i, token] of tokens.entries()) {
    if (vertical) c.fillText(token, 210, cursor + size / 2);
    else c.fillText(token, cursor, 180);
    cursor += advance[i] + size * em;
  }
  return [{ text: "x", box: [x, y, x + w, y + h] }];
}

const totals = { samples: 0, expected: 0, located: 0, extra: 0 };
const groups = new Map();
const regressions = [];
for (const [index, row] of cases.entries()) {
  const [kind] = row;
  if (!groups.has(kind)) groups.set(kind, { samples: 0, expected: 0, located: 0, extra: 0 });
  for (const theme of themes) {
    const truth = render(row, theme);
    for (const format of ["png", "jpeg"]) {
      const encoded =
        format === "png" ? canvas.toBuffer("image/png") : canvas.toBuffer("image/jpeg", 69);
      draw.drawImage(await loadImage(encoded), 0, 0);
      const hits = detectBalloons(draw.getImageData(0, 0, 420, 360));
      const located = truth.length
        ? score(
            truth,
            hits.map(({ box }) => ({ text: "x", box })),
          ).located
        : 0;
      const extra = hits.length - located;
      for (const counts of [totals, groups.get(kind)]) {
        counts.samples++;
        counts.expected += truth.length;
        counts.located += located;
        counts.extra += extra;
      }
      const sample = {
        index,
        kind,
        theme: theme[0],
        format,
        expected: truth.length,
        located,
        extra,
      };
      // Improvements on ellipses cannot compensate for losing another glyph.
      if (truth.length && ((!located && row[1] !== "…|…|…") || extra)) regressions.push(sample);
      if (process.argv.includes("--details")) console.log(JSON.stringify(sample));
    }
  }
}
console.log(
  JSON.stringify({ node: process.version, totals, groups: Object.fromEntries(groups) }, null, 2),
);
if (process.argv.includes("--check")) {
  assert.equal(totals.samples, 192);
  assert.equal(totals.expected, 156);
  assert.deepEqual(regressions, [], "Regressed lettering samples");
  assert.ok(totals.extra <= 2, "Unexpected region proposals");
}
