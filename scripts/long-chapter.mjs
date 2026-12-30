// Exercise a reader which sorts by path instead of using the ZIP entry order.
import { execFileSync } from "node:child_process";

export async function longChapter(page) {
  page.setDefaultTimeout(60000);
  const count = 1001;
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await page.evaluate(async (count) => {
    const source = document.createElement("canvas");
    source.width = 8;
    source.height = 8;
    const ctx = source.getContext("2d");
    const rows = [];
    for (let index = 0; index < count; index++) {
      ctx.fillStyle = `rgb(${index >> 8},${index & 255},64)`;
      ctx.fillRect(0, 0, 8, 8);
      const blob = await new Promise((resolve) => source.toBlob(resolve));
      const id = String(index + 1);
      rows.push({
        id,
        shelfId: "s1",
        title: "Chapter 1 image " + id,
        artist: "",
        notes: "",
        tags: [],
        sourcePage: "https://example.org/book/chapter-1",
        imageUrl: "https://example.org/" + id + ".png",
        host: "example.org",
        width: 8,
        height: 8,
        mime: blob.type,
        blob,
        bytes: blob.size,
        order: index,
        savedAt: index + 1,
      });
    }
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const transaction = db.transaction(["shelves", "pieces"], "readwrite");
      transaction.objectStore("shelves").put({ id: "s1", name: "ZIP study", createdAt: 1 });
      for (const row of rows) transaction.objectStore("pieces").put(row);
      await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }

  }, count);
  await page.reload();
  await page.locator(".vt-volume").first().waitFor();
  await click("Studio");
  await click("Add all");
  await click("Save files");
  await click("Pack CBZ");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Save CBZ" }).click(),
  ]);
  execFileSync("python", ["scripts/check-long-chapter.py", await download.path()], { stdio: "inherit" });
  await page.context().close();
}
