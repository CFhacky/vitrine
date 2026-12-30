// Enforce a real browser quota in a disposable profile. Keep all IndexedDB
// calls intact, including the rollback after a failed cabinet commit.
import assert from "node:assert/strict";

// Fill this disposable origin in 64 KiB chunks up to 16 MiB. Recovery
// needs to put back a larger value while its checkpoint is still present.
export async function fillPreferenceStorage(page) {
  const count = await page.evaluate(() => {
    const block = "a".repeat(64 * 1024);
    for (let n = 0; n < 256; n++) {
      try {
        localStorage.setItem("filler-" + n, block);
      } catch (error) {
        if (error.name !== "QuotaExceededError") throw error;
        return n;
      }
    }
    throw Error("Origin quota was larger than the test budget");
  });
  assert.ok(count > 0);
  return () => page.evaluate((count) => {
    for (let n = 0; n < count; n++) localStorage.removeItem("filler-" + n);
  }, count);
}

export async function restoreQuota(open, context, origin) {
  const page = await open();
  const cdp = await context.newCDPSession(page);
  const limit = (quotaSize) => cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize });
  const size = 8 * 1024 * 1024;
  await page.evaluate(async (size) => {
    localStorage.setItem("vitrine-theme", "archive");
    const data = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += 65536)
      crypto.getRandomValues(data.subarray(offset, offset + 65536));
    const blob = new Blob([data], { type: "image/png" });
    window.expected = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
    window.copy = {
      shelves: [{ id: "unsorted", name: "Unsorted", createdAt: 0 }],
      pages: [
        {
          id: "large",
          title: "storage probe",
          savedAt: 0,
          shelfId: "unsorted",
          imageUrl: "",
          sourcePage: "",
          host: "",
          artist: "",
          notes: "",
          tags: [],
          width: 1,
          height: 1,
          mime: blob.type,
          bytes: size,
          blob,
        },
      ],
      journal: {
        jobs: [{ url: "fixture" }],
        quarantine: [{ id: "held", input: { blob: new Blob(["held"]) } }],
      },
      preferences: { "vitrine-theme": "midnight" },
    };
    window.restore = () => window.vitrine.restoreCabinetCopy(window.copy, ["vitrine-theme"]);
  }, size);
  await limit(2 * 1024 * 1024);
  try {
    await assert.rejects(
      page.evaluate(() => window.restore()),
      /storage space.*retry/i,
    );
  } finally {
    await limit(undefined);
  }
  const inspect = async () => {
    const reader = await open();
    return reader.evaluate(async () => {
      const state = await window.vitrine.recoverInterruptedRestore();
      const journal = await window.vitrine.readImportArchive();
      const raw = await window.vitrine.readRawCabinet();
      return {
        state,
        theme: localStorage.getItem("vitrine-theme"),
        jobs: journal.jobs.map((job) => job.url),
        held: await Promise.all(journal.quarantine.map((row) => row.input.blob.text())),
        hashes: await Promise.all(
          raw.pages.map(async (row) =>
            Array.from(
              new Uint8Array(await crypto.subtle.digest("SHA-256", await row.blob.arrayBuffer())),
            ),
          ),
        ),
      };
    });
  };
  assert.deepEqual(await inspect(), {
    state: "none",
    theme: "archive",
    jobs: [],
    held: [],
    hashes: [],
  });
  await page.evaluate(() => window.restore());
  assert.deepEqual(await inspect(), {
    state: "none",
    theme: "midnight",
    jobs: ["fixture"],
    held: ["held"],
    hashes: [await page.evaluate(() => window.expected)],
  });
  console.log("PASS IndexedDB quota rollback and 8 MiB restore retry in a fresh tab.");
}
