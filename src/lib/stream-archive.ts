import { ExportIssue } from "./export-issue.ts";
import type { NamedFile } from "./export-set.ts";

// A repeatable source. A cancelled export may be retried with a new signal.
export type ArchivePlan = {
  length: number;
  produce: (signal: AbortSignal) => AsyncIterable<NamedFile>;
};
export type ArchiveFiles = NamedFile[] | ArchivePlan;

function checkName(name: string, seen: Set<string>) {
  const key = name.normalize("NFC").toLowerCase();
  if (
    seen.has(key) ||
    name.trim() !== name ||
    /[\\:\0]/.test(name) ||
    name.split("/").some((part) => !part || part === "." || part === "..") ||
    new TextEncoder().encode(name).length > 65535
  )
    throw new ExportIssue("Duplicate or invalid archive path. Check the volume before saving.");
  seen.add(key);
}

export async function* checkedArchive(plan: ArchivePlan, signal: AbortSignal) {
  signal.throwIfAborted();
  const names = new Set<string>();
  for await (const file of plan.produce(signal)) {
    signal.throwIfAborted();
    checkName(file.name, names);
    if (names.size > plan.length) throw new ExportIssue("Unexpected extra archive files.");
    yield file;
    signal.throwIfAborted();
  }
  if (names.size !== plan.length) throw new ExportIssue("Missing archive files. Review this volume.");
}

// Keep the existing classic ZIP path for readers that cannot open ZIP64.
// Use zip.js in stored mode with its native streams and no remote assets.
export async function streamZip64(
  files: ArchiveFiles,
  open: () => Promise<WritableStream<Uint8Array>>,
  signal: AbortSignal,
  progress?: (done: number, total: number) => void,
  mode: "descriptor" | "java" = "descriptor",
) {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(files.length) || files.length < 1)
    throw new ExportIssue("Choose at least one file.");
  // Eager callers can validate every path before opening a writable. A
  // streamed plan validates each path before writing, aborting on failure.
  if (Array.isArray(files)) {
    const seen = new Set<string>();
    for (const { name } of files) checkName(name, seen);
  }
  const { ZipWriter, BlobReader } = await import("@zip.js/zip.js/lib/zip-core-custom.js");
  // The optional two-pass path requires a staged destination whose abort
  // discards partial output. Ordinary streaming remains single-pass.
  const addJava = mode === "java" ? (await import("./java-zip-entry.ts")).addJavaEntry : null;
  signal.throwIfAborted();
  const destination = await open();
  try {
    signal.throwIfAborted();
    const writer = new ZipWriter(destination, {
      level: 0,
      zip64: true,
      useWebWorkers: false,
      bufferedWrite: false,
      preventClose: true,
    });
    let done = 0;
    const stream = Array.isArray(files) ? files : checkedArchive(files, signal);
    for await (const file of stream) {
      signal.throwIfAborted();
      if (addJava) await addJava(writer, file, signal);
      else await writer.add(file.name, new BlobReader(file.blob), { signal });
      progress?.(++done, files.length);
    }
    signal.throwIfAborted();
    await writer.close();
    signal.throwIfAborted();
    await destination.close();
  } catch (error) {
    await destination.abort(error).catch(() => {});
    throw error;
  }
}
