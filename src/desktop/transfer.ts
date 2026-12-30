import type { openLocalLibrary } from "./local-library.ts";
import { encodeBackup, decodeBackup, type CabinetCopy } from "../lib/backup.ts";
import { planFolder, prepareFolder } from "../lib/folder-import.ts";
import { randomUUID } from "node:crypto";

// Create a new, bounded transfer from the latest native rows. This is an
// import into a clean preview, not a copy of the native revision history.
// Reuse the folder importer for natural order, dimensions and image hashes.
export async function previewTransfer(
  catalog: Awaited<ReturnType<typeof openLocalLibrary>>,
  title: string,
  signal?: AbortSignal,
) {
  title = title.trim();
  if (
    !title ||
    title.startsWith(".") ||
    /[\\/:\0]/.test(title) ||
    title.length > 40 ||
    title.toLowerCase() === "unsorted"
  )
    throw Error("Choose a series name of 1–40 characters.");
  const rows = catalog.list();
  const plan = await planFolder(
    rows.map((row) => {
      const path = String(row.name);
      return {
        name: path.split("/").at(-1)!,
        size: Number(row.bytes),
        webkitRelativePath: title + "/" + path,
        async arrayBuffer() {
          const verified = await catalog.read(Number(row.revision));
          return Uint8Array.from(verified).buffer;
        },
      };
    }),
    "series",
  );
  if (plan.ignored || plan.series.length !== 1)
    throw Error("Select one series of supported images.");
  plan.series[0].title = title;
  const [book] = await prepareFolder(plan, signal);
  const shelfId = randomUUID(),
    now = Date.now();
  const copy: CabinetCopy = {
    shelves: [
      { id: "unsorted", name: "Unsorted", createdAt: now },
      { id: shelfId, name: title, createdAt: now },
    ],
    pages: book.pages.map((page, order) => ({
      ...page,
      id: randomUUID(),
      shelfId,
      savedAt: now,
      order,
      bytes: page.blob.size,
    })),
    preferences: {},
    journal: { jobs: [], quarantine: [] },
  };
  signal?.throwIfAborted();
  const backup = await encodeBackup(copy);
  const checked = await decodeBackup(backup);
  if (
    checked.pages.length !== rows.length ||
    checked.pages.some((page, i) => page.sourceDigest !== copy.pages[i].sourceDigest)
  )
    throw Error("Incomplete desktop transfer.");
  signal?.throwIfAborted();
  return backup;
}
