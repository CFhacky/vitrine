import { sampleOriginal, type PageProfile } from "./page-profile.ts";
import type { StudioChapter } from "./studio.ts";
import { spreadLookup, spreadSize } from "./volume-spreads.ts";
import { outputSize } from "./page-rotation.ts";
import { pageDigest } from "./page-digest.ts";
import { printPlacement, type PrintPreset } from "./print-layout.ts";
import { imageDimensions } from "./image-probe.ts";

type Finding = {
  page: number;
  section: number;
  position: number;
  originalProfile?: PageProfile;
  width?: number;
  height?: number;
  ppi?: number;
  rotation: number;
  side?: "left" | "right";
  checksum: "matched" | "changed" | "no baseline" | "unchecked";
  issues: string[];
};

async function decode(blob: Blob) {
  const header = imageDimensions(new Uint8Array(await blob.slice(0, 65536).arrayBuffer()));
  if (header && header.width * header.height > 48_000_000) return null;
  const image = await createImageBitmap(blob);
  try {
    let profile: PageProfile | undefined;
    try {
      profile = sampleOriginal(image);
    } catch {
      // A failed canvas sample must not imply that the original is corrupt.
    }
    return { width: image.width, height: image.height, profile };
  } finally {
    image.close();
  }
}

// Only return ordinal locations. Source hashes, URLs, filenames and titles
// stay in the cabinet. Read one original at a time, in the planned output order.
export async function reviewVolume({
  chapters,
  pageOffset = 0,
  print,
  minimumPpi,
  original,
  signal,
  progress,
  dimensions = decode,
}: {
  chapters: StudioChapter[];
  pageOffset?: number;
  print?: PrintPreset;
  minimumPpi: number;
  original: (id: string) => { blob: Blob | null; digest?: string };
  signal: AbortSignal;
  progress: (count: number) => void;
  dimensions?: (
    blob: Blob,
  ) => Promise<{ width: number; height: number; profile?: PageProfile } | null>;
}) {
  const rows: Finding[] = [];
  const seen = new Map<string, number>();
  const spreads = spreadLookup(chapters);
  let page = pageOffset;
  for (const [i, chapter] of chapters.entries()) {
    for (const [j, piece] of chapter.pieces.entries()) {
      signal.throwIfAborted();
      const second = spreads.ends.has(piece.id);
      if (!second) page++;
      const pair = spreads.starts.get(second ? chapter.pieces[j - 1].id : piece.id);
      const joined = pair
        ? spreadSize(chapter.pieces[second ? j - 1 : j], chapter.pieces[second ? j : j + 1])
        : null;
      const row: Finding = {
        page,
        side: pair ? ((pair[2] === "ltr") !== second ? "left" : "right") : undefined,
        section: i + 1,
        position: j + 1,
        issues: [],
        rotation: chapter.rotations?.get(piece.id) ?? 0,
        checksum: "unchecked",
      };
      if (
        joined &&
        (joined.width * joined.height > 48_000_000 || Math.max(joined.width, joined.height) > 16384)
      )
        row.issues.push("Spread exceeds editing limits.");
      const { blob, digest } = original(piece.id);
      if (!blob) row.issues.push("Original unavailable.");
      else {
        try {
          const hash = await pageDigest(blob);
          row.checksum = !digest ? "no baseline" : digest === hash ? "matched" : "changed";
          if (row.checksum === "changed") row.issues.push("Original checksum changed.");
          const first = seen.get(hash);
          if (first) row.issues.push("Same source bytes as page " + first + ".");
          else seen.set(hash, row.page);
        } catch {
          row.issues.push("Checksum unavailable.");
        }
        signal.throwIfAborted();
        try {
          const size = await dimensions(blob);
          if (!size) row.issues.push("Over 48 megapixels. Decode skipped.");
          else {
            if (size.profile) {
              row.originalProfile = size.profile;
              if (size.profile.tone !== "varied")
                row.issues.push(
                  "Original looks " + size.profile.tone + ". Check details before printing.",
                );
              if (size.profile.transparent)
                row.issues.push("Original includes transparency. Review against white paper.");
            }
            const crop = chapter.crops?.get(piece.id);
            const output = outputSize(size, chapter.rotations?.get(piece.id), crop);
            if (!output) row.issues.push("The crop no longer fits the original.");
            row.width = output?.width ?? size.width;
            row.height = output?.height ?? size.height;
            if (row.width !== piece.width || row.height !== piece.height)
              row.issues.push("Recorded dimensions differ.");
            if (
              (row.rotation || crop) &&
              (size.width * size.height > 48_000_000 || Math.max(size.width, size.height) > 16384)
            )
              row.issues.push("Exceeds editing limits.");
            if (print) {
              row.ppi = Math.floor(
                printPlacement(joined?.width ?? row.width, joined?.height ?? row.height, print).ppi,
              );
              if (row.ppi < minimumPpi) row.issues.push(row.ppi + " ppi at selected paper size.");
            }
          }
        } catch {
          row.issues.push("Could not decode the original.");
        }
      }
      signal.throwIfAborted();
      rows.push(row);
      progress(rows.length);
    }
  }
  return {
    schemaVersion: 1,
    ...(print && {
      paper: print.paper,
      orientation: print.orientation,
      marginMm: print.marginMm,
      binding: print.binding && { side: print.binding.side, extraMm: print.binding.extraMm },
      minimumPpi,
    }),
    originals: {
      colour: rows.filter((row) => row.originalProfile?.palette === "colour").length,
      limitedColour: rows.filter((row) => row.originalProfile?.palette === "limited colour").length,
      monochrome: rows.filter((row) => row.originalProfile?.palette === "monochrome").length,
      unsampled: rows.filter((row) => !row.originalProfile).length,
    },
    total: rows.length,
    flagged: rows.filter((row) => row.issues.length).length,
    unverified: rows.filter((row) => row.checksum === "no baseline" || row.checksum === "unchecked")
      .length,
    rows,
  };
}
