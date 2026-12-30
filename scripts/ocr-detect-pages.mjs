// Browser-side decoding and image preparation. Only the compressed image
// crosses into this page. The detector receives just the decoded pixels.
export async function segmentPage(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, image.width, image.height);
  const start = performance.now();
  const regions = window.detectBalloons(pixels);
  const detectionMs = Math.round(performance.now() - start);
  const crops = regions.map(({ box, crop, vertical, negative }) => {
    const [x, y, right, bottom] = crop;
    const w = right - x,
      h = bottom - y;
    const tile = document.createElement("canvas");
    tile.width = w;
    tile.height = h;
    const draw = tile.getContext("2d");
    if (negative) draw.filter = "invert(1)";
    draw.drawImage(image, x, y, w, h, 0, 0, w, h);
    return { x, y, box, crop, vertical, negative, base64: tile.toDataURL().split(",")[1] };
  });
  return { crops, detectionMs };
}

// Held-out pages use a new scene, layout, typeface and text, three regions
// and a blank sign. One dark caption and two light speech balloons alternate.
export function holdoutPage({ lang, small }) {
  const lines = {
    eng: ["Seven rooftops", "Hide the brass key", "Catch that train"],
    spa: ["Siete tejados", "Salta el muro", "El tren llegó"],
    fra: ["Sept toitures", "Passe la frontière", "La gare fermée"],
    jpn: ["七つの屋根", "最後の駅", "真夜中"],
    jpn_vert: ["列車の汽笛", "駅の時計", "白い煙"],
  }[lang];
  const vertical = lang === "jpn_vert",
    japanese = lang.startsWith("jpn");
  const canvas = document.createElement("canvas");
  canvas.width = 1330;
  canvas.height = 1710;
  const c = canvas.getContext("2d");
  c.fillStyle = "#cd967c";
  c.fillRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < 22; i++) {
    const x = i * 64 - 15,
      y = 110 + ((i * 89) % 655);
    c.fillStyle = i % 2 ? "#4b586e" : "#393948";
    c.fillRect(x, y, 63, 1600);
    c.fillStyle = "#f3bd7e";
    for (let j = y + 18; j < 1690; j += 78) {
      c.fillRect(x + 8, j, 12, 20);
      if ((j + i) % 3) c.fillRect(x + 33, j, 14, 22);
    }
  }
  c.fillStyle = "#562837";
  c.fillRect(0, 1050, 1330, 270);
  c.fillStyle = "#add6c8";
  for (let x = 30; x < 1330; x += 128) c.fillRect(x, 1100, 88, 84);
  c.fillStyle = "#273146";
  for (let x = 68; x < 1330; x += 224) {
    c.beginPath();
    c.arc(x, 1320, 58, 0, Math.PI * 2);
    c.fill();
  }
  c.fillStyle = "#faf8ea";
  c.fillRect(776, 625, 317, 134);
  const size = small ? 23 : 35;
  c.font =
    "bold " +
    size +
    "px " +
    (japanese ? '"Noto Serif CJK JP","Yu Mincho",serif' : '"DejaVu Serif",Georgia,serif');
  const truth = [],
    balloons = [];
  for (const [i, text] of lines.entries()) {
    const [x, y] = [
      [885, 298],
      [393, 794],
      [954, 1438],
    ][i];
    const w = vertical ? [86, 73, 69][i] : [270, 280, 224][i];
    const h = vertical ? [224, 189, 210][i] : [96, 72, 112][i];
    const inverse = i === 1;
    c.fillStyle = inverse ? "#202436" : "#f2eadb";
    c.strokeStyle = inverse ? "#fff" : "#292422";
    c.lineWidth = 7;
    c.beginPath();
    if (inverse) c.roundRect(x - w, y - h, w * 2, h * 2, 13);
    else c.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    balloons.push([x - w, y - h, x + w, y + h]);
    c.fillStyle = inverse ? "#fcf8f2" : "#302733";
    function word(str, x, y) {
      const m = c.measureText(str);
      c.fillText(str, x, y);
      return [
        x - m.actualBoundingBoxLeft,
        y - m.actualBoundingBoxAscent,
        x + m.actualBoundingBoxRight,
        y + m.actualBoundingBoxDescent,
      ].map(Math.round);
    }
    if (vertical) {
      const boxes = Array.from(text, (glyph, j) =>
        word(glyph, x - size / 2, y + (j + 0.8 - text.length / 2) * size * 1.3),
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
      const width = c.measureText(text).width;
      if (width > 1.8 * w) throw Error("Held-out fixture font too wide");
      let left = x - width / 2;
      for (const token of text.split(" ")) {
        truth.push({ text: token, box: word(token, left, y + size * 0.4) });
        left += c.measureText(token + " ").width;
      }
    }
  }
  const url = small ? canvas.toDataURL("image/jpeg", 0.61) : canvas.toDataURL();
  return { base64: url.split(",")[1], truth, balloons };
}
