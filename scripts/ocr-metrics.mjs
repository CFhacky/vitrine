// Boxes are [left, top, right, bottom] in original image pixels.
export function parseWords(tsv) {
  const [header, ...rows] = tsv.split(/\r?\n/);
  if (!header.startsWith("level\tpage_num\t") || !header.endsWith("conf\ttext"))
    throw Error("Expected a Tesseract word-level TSV response");
  const words = [];
  for (const row of rows) {
    const cols = row.split("\t");
    if (cols[0] !== "5" || !cols[11]?.trim()) continue;
    const [x, y, w, h] = cols.slice(6, 10).map(Number);
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w < 1 || h < 1)
      throw Error("Invalid OCR word coordinates");
    words.push({
      text: cols[11],
      box: [x, y, x + w, y + h],
      line: cols.slice(1, 5).join("."),
      confidence: Number(cols[10]),
    });
  }
  return words;
}

function phrases(words) {
  const rows = new Map();
  for (const { text, line, box } of words) {
    const group = rows.get(line);
    if (!group) rows.set(line, { text, box: box.slice() });
    else {
      group.text += text;
      for (let i = 0; i < 4; i++)
        group.box[i] = (i < 2 ? Math.min : Math.max)(group.box[i], box[i]);
    }
  }
  return [...rows.values()];
}

const normal = (s) => s.normalize("NFKC").toLowerCase().replace(/\s/g, "");
function distance(reference, actual) {
  const a = Array.from(reference),
    b = Array.from(actual);
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 0; i < a.length; i++) {
    const row = [i + 1];
    for (let j = 0; j < b.length; j++)
      row.push(Math.min(row[j] + 1, last[j + 1] + 1, last[j] + Number(a[i] !== b[j])));
    last = row;
  }
  return last.at(-1);
}

function iou(a, b) {
  const area = ([x, y, r, d]) => (r - x) * (d - y);
  const width = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const height = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return (width * height) / (area(a) + area(b) - width * height);
}

// Character error rate includes insertions and order errors, so can exceed
// 100%. Count a highlight only if the text is exact and overlap is >= 0.5.
// Match duplicate text to the nearest unused box so one hit cannot score twice.
export function score(truth, words, usePhrases = false) {
  const detected = usePhrases ? phrases(words) : words;
  const join = (tokens) => normal(tokens.map((t) => t.text).join(""));
  const target = join(truth);
  const text = join(words);
  const chars = Array.from(target).length;
  if (!chars) throw Error("Missing OCR reference");
  const errors = distance(target, text);
  const pairs = truth
    .flatMap((token) =>
      detected
        .filter((row) => normal(row.text) === normal(token.text))
        .map((row) => ({ token, row, overlap: iou(token.box, row.box) })),
    )
    .sort((a, b) => b.overlap - a.overlap);
  const matched = new Set(),
    used = new Set();
  let located = 0;
  for (const { token, row, overlap } of pairs) {
    if (matched.has(token) || used.has(row)) continue;
    matched.add(token);
    used.add(row);
    if (overlap >= 0.5) located++;
  }
  const exact = matched.size;
  return {
    text,
    chars,
    errors,
    cerPercent: Number(((100 * errors) / chars).toFixed(1)),
    unit: usePhrases ? "phrase" : "word",
    expected: truth.length,
    detected: detected.length,
    exact,
    located,
  };
}
