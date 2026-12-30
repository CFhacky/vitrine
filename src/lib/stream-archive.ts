import { stageExport } from "./export-stage.ts";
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
  const source = plan.produce(signal)[Symbol.asyncIterator]();
  let finished = false;
  let pending = false;
  try {
    while (true) {
      signal.throwIfAborted();
      pending = true;
      const next = await stageExport(source.next(), signal);
      pending = false;
      signal.throwIfAborted();
      if (next.done) {
        finished = true;
        break;
      }
      checkName(next.value.name, names);
      if (names.size > plan.length) throw new ExportIssue("Unexpected extra archive files.");
      yield next.value;
    }
  } finally {
    // A canvas encoder cannot be interrupted. Its generator queues return()
    // behind next(), so release the destination without waiting for pixels.
    if (!finished && source.return) {
      if (pending && signal.aborted) void source.return().catch(() => {});
      else await source.return();
    }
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
  signal.throwIfAborted();
  const destination = await stageExport(open(), signal, (late, reason) => late.abort(reason));
  try {
    signal.throwIfAborted();
    // zip.js awaits each write, including the final central directory.
    // Keep ownership of the underlying stream here so a stalled write
    // cannot hold its lock or force a close after the user cancels.
    const staging = new WritableStream<Uint8Array>({
      async write(chunk) {
        signal.throwIfAborted();
        const output = destination.getWriter();
        try {
          await stageExport(output.write(chunk), signal);
        } finally {
          output.releaseLock();
        }
      },
    });
    const writer = new ZipWriter(staging, {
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
      const size = file.blob.size;
      const entry = await writer.add(file.name, new BlobReader(file.blob), { signal });
      signal.throwIfAborted();
      // ZIP CRC covers the bytes actually read, even if the stream ended early.
      if (entry.uncompressedSize !== size)
        throw new ExportIssue("Source size changed while preparing ZIP64. Check the original files and retry.");
      progress?.(++done, files.length);
    }
    signal.throwIfAborted();
    await writer.close();
    signal.throwIfAborted();
    await destination.close();
  } catch (error) {
    // Native streams may defer abort until an in-flight disk write returns.
    void destination.abort(error).catch(() => {});
    throw error;
  }
}
