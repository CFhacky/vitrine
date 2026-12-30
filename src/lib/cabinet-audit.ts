import { pageTargets } from "./page-targets.ts";
import type { Piece, Shelf } from "./cabinet-store.ts";
import { reconcileChapter, type ChapterJob, type HeldPage } from "./import-journal.ts";
import { canonicalPage } from "./library.ts";

export type AuditFinding = {
  severity: "error" | "warning";
  detail: string;
  /** For dispatch only. Do not display or log the original source URL. */
  repairUrl?: string;
};

function canRepair(url: string) {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

type Placement = Pick<Piece, "shelfId" | "title" | "sourcePage" | "imageUrl" | "originals">;

// Audit and repair must account for the same original pages. A join may
// itself contain earlier joins or originals belonging to another shelf.
export function* pagePlacements(root: Placement) {
  if (!root.originals?.length) {
    yield root;
    return;
  }
  const visited = new Set<Placement>();
  const stack = [root];
  while (stack.length) {
    const page = stack.pop()!;
    if (visited.has(page)) continue;
    visited.add(page);
    yield page;
    for (const original of page.originals ?? []) stack.push(original);
  }
}

/** Compare the stored inventory with known import expectations. Does not fetch URLs,
 * inspect pixels, mutate the journal, or log source addresses. */
export function auditCabinet(input: {
  pages: Piece[];
  shelves: Shelf[];
  jobs: ChapterJob[];
  held: HeldPage[];
  bookmarks: string[];
}): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const error = (detail: string) => findings.push({ severity: "error", detail });
  const warn = (detail: string) => findings.push({ severity: "warning", detail });
  const names = new Map(input.shelves.map(s => [s.id, s.name]));
  const activeIds = new Set<string>();
  const sources = new Map<string, Set<string>>();
  const sourceKey = (shelf: string, source: string) => JSON.stringify([shelf, canonicalPage(source)]);

  function inspect(root: Placement, label: string) {
    // The stitched output often inherits its first original's URL. Count that
    // placement once inside this output, but flag it in a second stored row.
    const own = new Set<string>();
    for (const page of pagePlacements(root)) {
      if (!names.has(page.shelfId)) error(label + " refers to a missing shelf.");
      if (!page.imageUrl) continue; // Local files have no remote identity.
      const key = sourceKey(page.shelfId, page.sourcePage);
      const identity = JSON.stringify([key, page.imageUrl]);
      if (own.has(identity)) continue;
      own.add(identity);
      const images = sources.get(key) ?? new Set<string>();
      if (images.has(page.imageUrl)) warn(label + " repeats a page placement in this chapter.");
      images.add(page.imageUrl);
      sources.set(key,images);
    }
  }

  for (const page of input.pages) {
    for (const { id } of pageTargets(page)) {
      if (activeIds.has(id)) error("Duplicate page ID for " + page.title + ".");
      activeIds.add(id);
    }
    inspect(page, "Page " + page.title);
  }
  for (const held of input.held) inspect(held.input, "Held page " + held.input.title);
  for (const id of new Set(input.bookmarks)) {
    if (!activeIds.has(id)) warn("Bookmark points to an unavailable page (" + id + ").");
  }
  for (const job of input.jobs) {
    const shelf = names.get(job.shelfId);
    if (shelf === undefined) error("Import " + job.label + " refers to a missing shelf.");
    const label = (shelf ? shelf + " / " : "") + job.label + " — ";
    const images = sources.get(sourceKey(job.shelfId, job.url)) ?? new Set<string>();
    const verified = reconcileChapter(job, images);
    if (verified.state === "incomplete") {
      const detail = label + verified.reason;
      // Reconciliation uses the current cabinet, including quarantined and
      // stitched originals, even when the journal still claims completion.
      if (shelf !== undefined && canRepair(job.url)) {
        findings.push({ severity: "error", detail, repairUrl: job.url });
      } else error(detail);
    } else if (verified.state === "unverified") warn(label + "No source inventory. Completeness unknown.");
    else if (job.state !== "complete" || job.missing.length) {
      warn(label + "All expected pages accounted for. Recheck the outstanding import record.");
    }
  }
  return findings;
}
