// Optional startup-browser.mjs 1000 compact full --text [--tmp-profile].
// Measure after the first reader turn. Include interaction and two frames.
import assert from "node:assert/strict";

export async function measureSearch(page, pages, count) {
  const stamp = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))),
  ));
  const start = await stamp();
  await page.getByRole("button", { name: "Search page text" }).press("Enter");
  await page.getByText(pages + " pages indexed", { exact: true }).waitFor();
  const opened = await stamp();
  const id = count + "-5-10";
  const token = "Archive-" + id + ".";
  await page.getByRole("searchbox").fill(token);
  const hit = page.getByRole("button", {
    name: "Open page · Book " + count + " · Chapter 5 · p. 10", exact: true,
  });
  await hit.waitFor();
  const found = await stamp();
  assert.deepEqual(await page.locator(".vt-search mark").allTextContents(), [token]);
  const beforeJump = await stamp();
  await hit.press("Enter");
  const image = page.locator('.vr-pages img[alt="Chapter 5 image 10"]');
  await image.waitFor();
  await image.evaluate((img) => img.decode());
  const jumped = await stamp();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("vitrine-progress")).history[0]), id);
  return {
    openSearch: Math.round(opened - start),
    findPage: Math.round(found - opened),
    jump: Math.round(jumped - beforeJump),
  };
}
