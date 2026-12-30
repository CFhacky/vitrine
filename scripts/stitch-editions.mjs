import assert from "node:assert/strict";
import { join } from "node:path";
import JSZip from "jszip";

// Start with the split originals. Follow a saved join through a second
// stitch, split and three real backup downloads to empty browser profiles.
export async function transferEditions({
  page,
  freshCabinet,
  button,
  dir,
  images,
  originals,
  joined,
}) {
  const title = "Split study";
  const other = "Alternate edition";
  const volume = (name) => page.locator(".vt-volume").filter({ hasText: name });
  const thumbs = () => page.locator("button[data-piece]");
  const expand = async (name) => {
    await volume(name).click();
    await page.locator(".vt-chapter > button[aria-expanded]").click();
    await thumbs().first().waitFor();
    return thumbs().evaluateAll((rows) => rows.map((row) => row.dataset.piece));
  };
  await page.reload();
  await volume(title).waitFor();
  const zip = new JSZip();
  zip.file("1.png", images[3], { base64: true });
  zip.file("2.png", images[0], { base64: true });
  await page.locator('input[accept*=".cbz"]').setInputFiles({
    name: other + ".cbz",
    mimeType: "application/zip",
    buffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  await volume(other).waitFor();
  const shelf = async (name) =>
    (await volume(name).getAttribute("data-library-anchor")).slice("cover-".length);
  const primary = await shelf(title);
  const alternate = await shelf(other);
  assert.notEqual(primary, alternate);
  const alternatePages = await expand(other);
  assert.equal(alternatePages.length, 2);
  const assertImages = async (expected) => {
    const pictures = await thumbs()
      .locator("img")
      .evaluateAll((elements) =>
        Promise.all(
          elements.map(async (image) => {
            const bytes = await (await fetch(image.src)).arrayBuffer();
            return Array.from(new Uint8Array(bytes));
          }),
        ),
      );
    assert.deepEqual(
      pictures.map((bytes) => Buffer.from(bytes).toString("base64")),
      expected,
    );
  };
  const metadata = {
    alternateTitle: "",
    author: "",
    artist: "",
    status: "",
    notes: "",
    tags: [],
    arcs: [],
  };
  const records = {
    [primary]: metadata,
    [alternate]: { ...metadata, edition: "Reprint", editionOf: primary },
  };
  const readLater = [
    { anchor: joined, shelf: primary, series: title, chapter: "Chapter 1" },
    { anchor: alternatePages[0], shelf: alternate, series: other, chapter: "Chapter 1" },
  ];
  const preferences = () =>
    page.evaluate(() =>
      Object.fromEntries(
        ["vitrine-series-meta-v1", "vitrine-progress", "vitrine-notebook-v1", "vitrine-covers"].map(
          (key) => [key, localStorage.getItem(key)],
        ),
      ),
    );
  await page.evaluate(
    ({ records, readLater }) => {
      localStorage.setItem("vitrine-series-meta-v1", JSON.stringify(records));
      const progress = JSON.parse(localStorage.getItem("vitrine-progress"));
      localStorage.setItem("vitrine-progress", JSON.stringify({ ...progress, readLater }));
    },
    { records, readLater },
  );
  const expected = await preferences();
  const ids = [...originals];
  for (const [cycle, count] of [4, 3, 4].entries()) {
    await page.reload();
    await volume(title).waitFor();
    await button(page, "Cabinet backup").click();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      button(page, "Download backup").click(),
    ]);
    const path = join(dir, "edition-" + cycle + ".vitrine");
    await download.saveAs(path);
    await page.context().close();
    page = await freshCabinet();
    assert.equal((await preferences())["vitrine-series-meta-v1"], null);
    await button(page, "Cabinet backup").click();
    await page.locator("input[accept='.vitrine']").setInputFiles(path);
    await page
      .getByText(new RegExp("Verified " + (count + alternatePages.length) + " pages"))
      .waitFor();
    await button(page, "Restore into empty cabinet").click();
    await volume(other).waitFor();
    assert.equal(await shelf(title), primary);
    assert.equal(await shelf(other), alternate);
    assert.deepEqual(await preferences(), expected);
    await button(page, "Read later").click();
    const available = page.locator(".vl-open:enabled");
    await available.nth(1).waitFor();
    assert.match(
      await available.first().innerText(),
      new RegExp(title + ".*Read · " + count + " pages", "s"),
    );
    assert.match(await available.nth(1).innerText(), new RegExp(other + ".*Read · 2 pages", "s"));
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.deepEqual(await expand(other), alternatePages);
    await assertImages([images[3], images[0]]);
    await button(page, "Compare editions").waitFor();
    await page.reload();
    assert.deepEqual(await expand(title), ids);
    if (count === originals.length) await assertImages(images);
    if (cycle === 0) {
      await button(page, "Stitch 1 split pages").click();
      await button(page, "Restore split originals").waitFor();
      const currentJoin = await thumbs().nth(1).getAttribute("data-piece");
      assert.ok(currentJoin && currentJoin !== joined && !originals.includes(currentJoin));
      ids.splice(1, 2, currentJoin);
    } else if (cycle === 1) {
      await button(page, "Restore split originals").click();
      await thumbs().nth(3).waitFor();
      ids.splice(1, 1, ...originals.slice(1, 3));
    }
    console.log(
      "PASS edition backup " +
        (cycle + 1) +
        ": " +
        count +
        " primary pages and 2 alternate pages, shelf IDs, links, notes and saved join.",
    );
  }
  await page.context().close();
}
