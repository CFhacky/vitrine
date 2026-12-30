// node scripts/classic-zip-memory.mjs [1–4096 pages] with Chromium and Python 3.
// Defaults to 4,096 distinct PNGs. Process PSS is available on Linux only.
// Run once per revision with the same count. The sampled peaks cover CBZ
// generation only. Fixture setup, download and independent readback are excluded.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import { measure } from "./publish-memory.mjs";

const count = Number(process.argv[2] ?? 4096);
assert.ok(process.argv.length <= 3 && Number.isInteger(count) && count > 0 && count <= 4096);
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
// Each 32 x 32 grayscale PNG encodes the page ordinal in its first two pixels.
// Store the scanlines without compression so each image has the same length.
const fixture = String.raw`
import hashlib, struct, sys, zipfile, zlib
def u32(value):
    return struct.pack(">I", value)
def chunk(tag, data):
    return u32(len(data)) + tag + data + u32(zlib.crc32(tag + data))
def page(i):
    rows = bytearray()
    for y in range(32):
        rows.append(0)
        rows.extend((i*x + 13*y + i) % 256 for x in range(32))
    rows[1:3] = struct.pack(">H", i)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", u32(32)*2 + bytes((8,0,0,0,0))) +
            chunk(b"IDAT", zlib.compress(rows, 0)) + chunk(b"IEND", b""))
count = int(sys.argv[1])
if len(sys.argv) == 2:
    for i in range(count):
        sys.stdout.buffer.write(page(i))
else:
    with zipfile.ZipFile(sys.argv[2]) as archive:
        if len(archive.infolist()) != count:
            raise ValueError("Unexpected page count")
        for i, entry in enumerate(archive.infolist()):
            name = f"Café-墨/{128-i//32:03}-" + "章"*50 + f"/{i:04}-" + "頁"*48 + ".png"
            if entry.extract_version != 20 or entry.compress_type != zipfile.ZIP_STORED:
                raise ValueError("Expected classic stored ZIP")
            if entry.filename != name or archive.read(entry) != page(i):
                raise ValueError("Unexpected path, ordering or original image")
    with open(sys.argv[2], "rb") as result:
        print(hashlib.sha256(result.read()).hexdigest())
`;
const args = ["-c", fixture, String(count)];
const input = execFileSync(python, args, { maxBuffer: 8 * 1024 * 1024 });
const [bundle] = await build({
  configFile: false,
  publicDir: false,
  logLevel: "error",
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL("../src/lib/export-set.ts", import.meta.url)),
      name: "classic",
      formats: ["iife"],
    },
  },
});

const browser = await chromium.launch({ channel: "chromium" });
try {
  const page = await browser.newPage();
  const origin = "https://vitrine.test/";
  await page.route("**/*", (route) => {
    if (route.request().url() === origin)
      return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
    if (route.request().url() === origin + "pages") return route.fulfill({ body: input });
    return route.abort();
  });
  await page.goto(origin);
  await page.addScriptTag({ content: bundle.output[0].code });
  await page.evaluate(async (count) => {
    const bytes = new Uint8Array(await (await fetch("/pages")).arrayBuffer());
    const size = bytes.length / count;
    window.pages = Array.from({ length: count }, (_, i) => {
      const folder = String(128 - Math.floor(i / 32)).padStart(3, "0");
      const ordinal = String(i).padStart(4, "0");
      const name = `Café-墨/${folder}-${"章".repeat(50)}/${ordinal}-${"頁".repeat(48)}.png`;
      const blob = new Blob([bytes.subarray(i * size, (i + 1) * size)], { type: "image/png" });
      return { name, blob };
    });
    const image = await createImageBitmap(window.pages[0].blob);
    image.close();
  }, count);
  const cdp = await browser.newBrowserCDPSession();
  const renderer = await page.context().newCDPSession(page);
  await renderer.send("HeapProfiler.collectGarbage");
  async function sample() {
    const [pss, memory] = await Promise.all([measure(cdp), renderer.send("Runtime.getHeapUsage")]);
    return {
      ...pss,
      heapKiB: Math.round(memory.usedSize / 1024),
      backingKiB: Math.round(memory.backingStorageSize / 1024),
    };
  }
  const samples = [await sample()];
  let running = true;
  const monitor = (async () => {
    while (running) {
      await delay(35);
      if (running) samples.push(await sample());
    }
  })();
  let output;
  try {
    output = await page.evaluate(async () => {
      const start = performance.now();
      window.archive = await window.classic.cbzStored(window.pages);
      return { elapsedMs: Math.round(performance.now() - start), outputBytes: window.archive.size };
    });
    samples.push(await sample());
  } finally {
    running = false;
    await monitor;
  }
  const peak = {};
  for (const sample of samples)
    for (const [key, value] of Object.entries(sample)) peak[key] = Math.max(peak[key] ?? 0, value);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.evaluate(() => {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(window.archive);
      link.download = "fixture.cbz";
      link.click();
    }),
  ]);
  const sha256 = execFileSync(python, [...args, await download.path()], {
    encoding: "utf8",
  }).trim();
  assert.match(sha256, /^[0-9a-f]{64}$/);
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      count,
      inputBytes: input.length,
      ...output,
      initial: samples[0],
      peak,
      samples: samples.length,
      sha256,
    }),
  );
} finally {
  await browser.close();
}
