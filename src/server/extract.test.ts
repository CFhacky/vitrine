import assert from "node:assert/strict";
import test from "node:test";
import { extractPage, listFollowLinks } from "./extract.server.ts";

const HTML = `<!doctype html>
<html><head>
  <base href="https://museum.example/art/">
  <title>Night Study</title>
  <meta property="og:title" content="Night Study — Museum">
  <meta property="og:site_name" content="Museum">
  <meta name="author" content="A. Painter">
  <meta property="og:image" content="https://cdn.example/night.jpg">
  <meta property="og:image" content="/relative-share.png">
</head><body>
  <img src="/icons/favicon.ico" width="16" height="16" alt="icon">
  <img src="pixel.gif" width="1" height="1" alt="pixel">
  <img src="sketch.jpg" alt="Pencil sketch" width="800" height="600">
  <img srcset="small.jpg 100w, large.jpg 1200w" alt="Large study">
  <a href="plate.png">Plate</a>
  <a href="/about">About</a>
  <script type="application/ld+json">{"image":{"url":"https://cdn.example/ld.jpg"}}</script>
</body></html>`;

test("a chapter page keeps every numbered image, including a junk-looking filename", () => {
  const html = `<html><body>
    <img lazyload src='https://cdn.example/Record Of Ragnarok/page-pixel-01.jpg' alt='Record Of Ragnarok, Chapter 85 image 01'>
    <img lazyload src='https://cdn.example/Record Of Ragnarok/page-02.jpg' alt='Record Of Ragnarok, Chapter 85 image 02'>
    <img src="https://storage.example/cup-border.png" alt="Ko-fi donations">
    <img src="https://cdn.example/Record Of Ragnarok/page-03.jpg" alt="Record Of Ragnarok, Chapter 85 image 03">
  </body></html>`;
  const page = extractPage(html, "https://reads.example/comic/record-of-ragnarok-chapter-85/");
  const numbered = page.images.filter((image) => /image \d+/.test(image.alt));
  assert.equal(numbered.length, 3);
  assert.equal(numbered[0]?.alt, "Record Of Ragnarok, Chapter 85 image 01");
  assert.equal(numbered[2]?.alt, "Record Of Ragnarok, Chapter 85 image 03");
  assert.equal(page.images.some((image) => image.url.includes("cup-border")), false);
});

test("extracts pictures and skips icons", () => {
  const page = extractPage(HTML, "https://museum.example/art/night");
  assert.equal(page.title, "Night Study — Museum");
  assert.equal(page.siteName, "Museum");
  assert.equal(page.credit, "A. Painter");
  const urls = page.images.map((image) => image.url);
  assert.ok(urls.includes("https://cdn.example/night.jpg"));
  assert.ok(urls.includes("https://museum.example/relative-share.png"));
  assert.ok(urls.includes("https://museum.example/art/sketch.jpg"));
  assert.ok(urls.includes("https://museum.example/art/large.jpg"));
  assert.ok(!urls.includes("https://museum.example/art/small.jpg"));
  assert.ok(urls.includes("https://museum.example/art/plate.png"));
  assert.ok(urls.includes("https://cdn.example/ld.jpg"));
  assert.equal(urls.some((url) => url.includes("favicon") || url.includes("pixel")), false);
});

test("keeps 200 pictures in document order", () => {
  const imgs = Array.from({ length: 210 }, (_, index) => `<img src="page-${index}.jpg" alt="Page ${index}">`).join("");
  const page = extractPage(`<html><body>${imgs}</body></html>`, "https://gallery.example/show");
  assert.equal(page.images.length, 200);
  assert.equal(page.images[0]?.url, "https://gallery.example/page-0.jpg");
  assert.equal(page.images[199]?.url, "https://gallery.example/page-199.jpg");
});

test("follows same-section links and next, not the rest of the site", () => {
  const html = `<html><body>
    <a href="/manga/record/chapter-1">Chapter 1</a>
    <a href="/manga/other">Other series</a>
    <a href="https://evil.example/manga/record/chapter-2">Offsite</a>
    <a href="/manga/record/login">Login</a>
    <a href="/manga/record/chapter-9" rel="next">Next</a>
    <a href="/about">About</a>
    <a href="?page=2">Next page</a>
  </body></html>`;
  const links = listFollowLinks(html, "https://reads.example/manga/record");
  assert.equal(links[0], "https://reads.example/manga/record/chapter-9");
  assert.ok(links.includes("https://reads.example/manga/record/chapter-1"));
  assert.ok(links.includes("https://reads.example/manga/record?page=2"));
  assert.equal(links.some((url) => url.includes("/manga/other")), false);
  assert.equal(links.some((url) => url.includes("evil.example")), false);
  assert.equal(links.some((url) => url.includes("login")), false);
  assert.equal(links.some((url) => url.endsWith("/about")), false);
});

test("a chapter page follows the rest of that series, not a different one", () => {
  const links = listFollowLinks(
    `<html><body>
      <a href="/comic/record-of-ragnarok-chapter-2">Chapter 2</a>
      <a href="/comic/record-of-ragnarok-chapter-80">Chapter 80</a>
      <a href="/comic/another-series-chapter-1">Other</a>
    </body></html>`,
    "https://reads.example/comic/record-of-ragnarok-chapter-1",
  );
  assert.ok(links.includes("https://reads.example/comic/record-of-ragnarok-chapter-2"));
  assert.ok(links.includes("https://reads.example/comic/record-of-ragnarok-chapter-80"));
  assert.equal(links.some((url) => url.includes("another-series")), false);
});
test("a chapter menu lists the rest of the series", () => {
  const links = listFollowLinks(
    `<html><body>
      <select>
        <option value="">Pick</option>
        <option value="/comic/record-of-ragnarok-chapter-3">Chapter 3</option>
        <option value="/comic/record-of-ragnarok-chapter-1">Chapter 1</option>
        <option value="/comic/another-series-chapter-1">Other</option>
      </select>
    </body></html>`,
    "https://reads.example/comic/record-of-ragnarok-chapter-2",
  );
  assert.deepEqual(links, [
    "https://reads.example/comic/record-of-ragnarok-chapter-1",
    "https://reads.example/comic/record-of-ragnarok-chapter-3",
  ]);
});
test("a site root does not follow every link", () => {
  const links = listFollowLinks(
    `<a href="/paintings">Paintings</a><a href="/?page=2">Next</a>`,
    "https://museum.example/",
  );
  assert.deepEqual(links, ["https://museum.example/?page=2"]);
});

test("prefers data-src over lazy-load placeholder src", () => {
  const page = extractPage(
    `<html><body>
      <img src="/assets/spinner.gif" data-src="https://cdn.example/ch1-p1.jpg" alt="Chapter 1 image 01">
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-lazy-src="https://cdn.example/ch1-p2.jpg" alt="Chapter 1 image 02">
    </body></html>`,
    "https://reads.example/comic/series-chapter-1/",
  );
  assert.deepEqual(
    page.images.map((item) => item.url),
    ["https://cdn.example/ch1-p1.jpg", "https://cdn.example/ch1-p2.jpg"],
  );
});

test("extracts images and nextUrl from ts_reader.run scripts", () => {
  const html = `<html><body><script>
    ts_reader.run({"sources":[{"source":"Server 1","images":["https://cdn.example/01.jpg","https://cdn.example/02.webp","https://cdn.example/03.png"]}],"nextUrl":"https://reads.example/comic/series-chapter-2/","prevUrl":""});
  </script></body></html>`;
  const page = extractPage(html, "https://reads.example/comic/series-chapter-1/");
  assert.deepEqual(
    page.images.map((i) => i.url),
    ["https://cdn.example/01.jpg", "https://cdn.example/02.webp", "https://cdn.example/03.png"],
  );
  assert.ok(page.follow.includes("https://reads.example/comic/series-chapter-2/"));
});

test("extracts chapter_preloaded_images JS arrays (Madara)", () => {
  const html = `<html><body><script>
    var chapter_preloaded_images = ["https:\\/\\/cdn.example\\/a.jpg","https:\\/\\/cdn.example\\/b.jpg","https:\\/\\/cdn.example\\/c.jpg"];
  </script></body></html>`;
  const page = extractPage(html, "https://reads.example/comic/series-chapter-1/");
  assert.deepEqual(
    page.images.map((i) => i.url),
    ["https://cdn.example/a.jpg", "https://cdn.example/b.jpg", "https://cdn.example/c.jpg"],
  );
});

test("extracts image arrays from __NEXT_DATA__ scripts", () => {
  const html = `<html><body><script id="__NEXT_DATA__" type="application/json">
    {"props":{"pageProps":{"cover":["https://cdn.example/cover.jpg"],"pages":["https://cdn.example/p1.jpg","https://cdn.example/p2.jpg","https://cdn.example/p3.jpg"]}}}
  </script></body></html>`;
  const page = extractPage(html, "https://reads.example/comic/series-chapter-1/");
  assert.deepEqual(
    page.images.map((i) => i.url),
    ["https://cdn.example/p1.jpg", "https://cdn.example/p2.jpg", "https://cdn.example/p3.jpg"],
  );
});


test("menu extraction shares the chapter parser for decimal and special releases", () => {
  const base = "https://example.org/comic/ash-";
  const html = '<option value="/comic/ash-chapter-13">13</option><a href="/comic/ash-chapter-12.5">12.5</a><a href="/comic/ash-special-1">Extra</a>';
  assert.deepEqual(listFollowLinks(html, base + "chapter-12"), [base+"chapter-12.5",base+"chapter-13",base+"special-1"]);
});
