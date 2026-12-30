// Test only. A disposable about:blank page receives pixels by ordinal,
// without a native shell, file URLs, HTTP server or persistent registration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalLibrary } from "../src/desktop/local-library.ts";
import { openOfflineBook } from "../src/desktop/offline-book.ts";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

export async function withOfflineFixture(check, { damagedImages = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "vitrine-offline-fixture-"));
  const source = join(root, "source"),
    storage = join(root, "managed");
  let browser, book;
  try {
    browser = await launchFixtureBrowser();
    const page = await browser.newPage({ offline: true });
    let requests = 0;
    page.on("request", () => requests++);
    await page.route("**/*", (route) => route.abort());
    const [red, blue, wide] = (
      await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 3;
        canvas.height = 2;
        const ctx = canvas.getContext("2d");
        return ["red", "blue", "lime"].map((color) => {
          if (color === "lime") {
            canvas.width = 8192;
            canvas.height = 4;
          }
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          return canvas.toDataURL("image/png").split(",")[1];
        });
      })
    ).map((data) => Buffer.from(data, "base64"));

    await mkdir(source);
    await mkdir(storage);
    await mkdir(join(source, "ch2"));
    await mkdir(join(source, "ch10"));
    await writeFile(join(source, "ch2/private-2.png"), red);
    await writeFile(join(source, "ch2/private-3.png"), blue);
    await writeFile(join(source, "ch10/private-10.png"), blue);
    await writeFile(join(source, "ch10/private-11.png"), wide);
    if (damagedImages) {
      // The GIF's real frame is 3×2. Some decoders enlarge a forged 1×1
      // canvas to match it. Others tolerate a PNG missing its final IEND.
      const gif = Buffer.from(
        "R0lGODdhAwACAIEAAP8AAAAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7",
        "base64",
      );
      const undersized = Buffer.from(gif);
      undersized.writeUInt16LE(1, 6);
      undersized.writeUInt16LE(1, 8);
      await writeFile(join(source, "ch10/private-12.gif"), undersized);
      await writeFile(join(source, "ch10/private-13.png"), red.subarray(0, -12));
      await writeFile(join(source, "ch10/private-14.gif"), gif);
    }
    const writer = await openLocalLibrary(storage, source);
    try {
      await writer.ingest(
        ["ch10/private-10.png", "ch2/private-2.png", "ch10/private-11.png"],
        "copy",
      );
      if (damagedImages)
        await writer.ingest(
          ["ch10/private-12.gif", "ch10/private-13.png", "ch10/private-14.gif"],
          "copy",
        );
      await writer.ingest(["ch2/private-3.png"], "reference");
    } finally {
      writer.close();
    }
    await rm(source, { recursive: true });
    book = await openOfflineBook(storage);
    assert.deepEqual(
      book.pages.map((p) => p.requiresSource),
      damagedImages
        ? [false, true, false, false, false, false, false]
        : [false, true, false, false],
    );

    // Only this top frame, only one numeric ordinal. No arbitrary paths,
    // revision IDs, host exceptions or encoded filesystem metadata.
    let closeDuringRead = false;
    await page.exposeBinding("readFixturePage", async ({ frame }, ...args) => {
      const [n] = args;
      if (
        frame !== page.mainFrame() ||
        frame.url() !== "about:blank" ||
        args.length !== 1 ||
        !Number.isSafeInteger(n) ||
        n < 1 ||
        n > book.pages.length
      )
        return { error: "invalid" };
      if (book.pages[n - 1].requiresSource) return { error: "offline" };
      try {
        const pending = book.read(n);
        if (closeDuringRead) book.close();
        const { mime, bytes } = await pending;
        return { mime, data: bytes.toString("base64") };
      } catch {
        return { error: "unavailable" };
      }
    });
    await page.evaluate(() => {
      window.fixtureBlob = async (ordinal) => {
        const response = await window.readFixturePage(ordinal);
        if (response.error) throw Error(response.error);
        if (
          Object.keys(response).sort().join() !== "data,mime" ||
          response.mime !== (ordinal === 7 ? "image/gif" : "image/png")
        )
          throw Error("Unexpected fixture response");
        const bytes = Uint8Array.from(atob(response.data), (char) => char.charCodeAt(0));
        return new Blob([bytes], { type: response.mime });
      };
    });
    const digest = createHash("sha256").update(red).digest("hex");
    await check(page, {
      pages: book.pages,
      damage: () => writeFile(join(storage, "objects", digest), blue),
      repair: () => writeFile(join(storage, "objects", digest), red),
      close: () => book.close(),
      closeOnRead: () => {
        closeDuringRead = true;
      },
      reopen: async () => {
        book.close();
        closeDuringRead = false;
        book = await openOfflineBook(storage);
      },
    });
    assert.equal(requests, 0);
  } finally {
    book?.close();
    await browser?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
