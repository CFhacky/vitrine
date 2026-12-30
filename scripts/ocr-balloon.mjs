// Pixel-only detector for single-line speech balloons. It looks for connected
// light or dark backgrounds surrounding a band of contrasting ink. No OCR
// results, sample labels, panel count or predetermined coordinates enter here.
export function detectBalloons({ data, width, height }) {
  const size = width * height;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    size > 16000000 ||
    data.length !== size * 4
  )
    throw Error("Invalid benchmark image");
  if (Math.min(width, height) < 24) return [];
  const tone = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const luma = (data[4 * i] * 77 + data[4 * i + 1] * 150 + data[4 * i + 2] * 29) >> 8;
    tone[i] = luma >= 172 ? 1 : luma <= 75 ? 2 : 0;
  }
  const seen = new Uint8Array(size);
  const queue = new Int32Array(size);
  const left = new Int32Array(height),
    right = new Int32Array(height);
  const top = new Int32Array(width),
    bottom = new Int32Array(width);
  const columns = new Uint8Array(width),
    rows = new Uint8Array(height);
  const results = [];
  for (let start = 0; start < size; start++) {
    if (!tone[start] || seen[start]) continue;
    const color = tone[start];
    let count = 0;
    function add(i) {
      if (!seen[i] && tone[i] === color) {
        seen[i] = 1;
        queue[count++] = i;
      }
    }
    add(start);
    let x0 = width,
      x1 = 0,
      y0 = height,
      y1 = 0;
    for (let pos = 0; pos < count; pos++) {
      const i = queue[pos],
        x = i % width,
        y = (i / width) | 0;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      if (x > 0) add(i - 1);
      if (x + 1 < width) add(i + 1);
      if (y > 0) add(i - width);
      if (y + 1 < height) add(i + width);
    }
    const w = x1 - x0 + 1,
      h = y1 - y0 + 1;
    if (count < 900 || count > size * 0.35 || count < w * h * 0.49 || Math.min(w, h) < 24) continue;
    // Restrict contrast probes to the horizontal and vertical interior,
    // leaving the outline and antialiasing outside the estimated text box.
    left.fill(width, y0, y1 + 1);
    right.fill(0, y0, y1 + 1);
    top.fill(height, x0, x1 + 1);
    bottom.fill(0, x0, x1 + 1);
    for (let k = 0; k < count; k++) {
      const i = queue[k],
        x = i % width,
        y = (i / width) | 0;
      left[y] = Math.min(left[y], x);
      right[y] = Math.max(right[y], x);
      top[x] = Math.min(top[x], y);
      bottom[x] = Math.max(bottom[x], y);
    }
    columns.fill(0, x0, x1 + 1);
    rows.fill(0, y0, y1 + 1);
    let ink = 0,
      l = x1,
      r = x0,
      t = y1,
      b = y0;
    for (let y = y0 + 4; y <= y1 - 4; y++) {
      for (let x = left[y] + 4; x <= right[y] - 4; x++) {
        if (y < top[x] + 4 || y > bottom[x] - 4 || tone[y * width + x] === color) continue;
        l = Math.min(l, x);
        r = Math.max(r, x);
        t = Math.min(t, y);
        b = Math.max(b, y);
        columns[x] = rows[y] = 1;
        ink++;
      }
    }
    const iw = r - l + 1,
      ih = b - t + 1;
    if (
      ink < 32 ||
      iw < 6 ||
      ih < 6 ||
      ink < iw * ih * 0.055 ||
      ink > iw * ih * 0.72 ||
      Math.max(iw, ih) < 1.4 * Math.min(iw, ih) ||
      iw > w * 0.95 ||
      ih > h * 0.95
    )
      continue;
    // A row of windows can look like a line of lettering. Check for
    // repeated gaps wider than the line is thick that dominate its length.
    const vertical = ih > iw;
    const occupied = vertical ? rows : columns;
    const length = Math.max(iw, ih);
    const thickness = Math.min(iw, ih);
    // Grilles and paired panel lights can have narrow gaps. A rectangular
    // grid fills the Cartesian product of its two projections. Require
    // repeated broad bars and near-solid coverage so outlined glyphs and
    // tightly tracked punctuation survive even at identical spacing.
    function bands(axis, start, end) {
      let pixels = 0;
      let runs = 0;
      let narrowest = Infinity;
      let run = 0;
      let previous = start;
      let pitch = 0;
      let regular = true;
      for (let i = start; i <= end; i++) {
        if (axis[i]) {
          pixels++;
          if (!run) {
            if (runs === 1) pitch = i - previous;
            if (runs > 1 && Math.abs(i - previous - pitch) > 1) regular = false;
            previous = i;
            runs++;
          }
          run++;
        } else if (run) {
          narrowest = Math.min(narrowest, run);
          run = 0;
        }
      }
      return { pixels, runs, regular, narrowest: Math.min(narrowest, run) };
    }
    const across = bands(columns, l, r);
    const down = bands(rows, t, b);
    if (
      across.regular &&
      down.regular &&
      across.runs * down.runs >= 6 &&
      Math.min(across.narrowest, down.narrowest) >= 8 &&
      ink >= 0.98 * across.pixels * down.pixels
    )
      continue;

    let gap = 0,
      breaks = 0,
      blank = 0;
    for (let i = vertical ? t : l, end = i + length; i < end; i++) {
      if (!occupied[i]) gap++;
      else {
        if (gap > thickness) {
          breaks++;
          blank += gap;
        }
        gap = 0;
      }
    }
    if (breaks >= 2 && blank * 2 > length) {
      // Spacing alone would discard emphasis such as S O S. Require
      // three separate blocks with a solid square of contrasting ink.
      // Flood fill is done. Reuse its queue for consecutive ink lengths.
      const streaks = queue;
      const side = Math.max(6, Math.ceil(thickness / 4));
      let blocks = 0;
      let found = false;
      streaks.fill(0, 0, thickness);
      for (let i = vertical ? t : l, end = i + length; i < end; i++) {
        if (!occupied[i]) {
          found = false;
          if (occupied[i - 1]) streaks.fill(0, 0, thickness);
          continue;
        }
        if (found) continue;
        let span = 0;
        for (let j = 0; j < thickness; j++) {
          const x = vertical ? l + j : i,
            y = vertical ? i : t + j;
          const inside =
            x >= left[y] + 4 && x <= right[y] - 4 && y >= top[x] + 4 && y <= bottom[x] - 4;
          streaks[j] = inside && tone[y * width + x] !== color ? streaks[j] + 1 : 0;
          span = streaks[j] >= side ? span + 1 : 0;
          if (span >= side) {
            found = true;
            blocks++;
            break;
          }
        }
      }
      if (blocks >= 3) continue;
    }
    const pad = Math.max(6, Math.ceil(thickness * 0.4));
    const box = [x0, y0, x1 + 1, y1 + 1];
    const crop = [
      Math.max(x0, l - pad),
      Math.max(y0, t - pad),
      Math.min(x1 + 1, r + 1 + pad),
      Math.min(y1 + 1, b + 1 + pad),
    ];
    results.push({ box, crop, vertical, negative: color === 2 });
  }
  // Read top to bottom. Use right-to-left order for vertical columns in
  // the same row, and left-to-right for horizontal lettering.
  results.sort((a, b) => a.crop[1] - b.crop[1]);
  const ordered = [];
  while (results.length) {
    const row = [results.shift()];
    let limit = row[0].crop[3];
    while (results.length && results[0].crop[1] < limit) {
      limit = Math.min(limit, results[0].crop[3]);
      row.push(results.shift());
    }
    const direction = row.every((item) => item.vertical) ? -1 : 1;
    ordered.push(...row.sort((a, b) => direction * (a.crop[0] - b.crop[0])));
  }
  return ordered;
}
