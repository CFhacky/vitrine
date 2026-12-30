import type { NamedFile } from "./export-set.ts";

// Keep the existing classic ZIP path for readers that cannot open ZIP64.
// Use zip.js in stored mode with its native streams and no remote assets.
export async function streamZip64(
  files: NamedFile[],
  open: () => Promise<WritableStream<Uint8Array>>,
  signal: AbortSignal,
  progress?: (done: number, total: number) => void,
) {
  signal.throwIfAborted();
  if (!files.length) throw Error("Choose at least one file.");
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  for (const { name } of files) {
    const key = name.normalize("NFC").toLowerCase();
    if (
      seen.has(key) ||
      name.trim() !== name ||
      /[\\:\0]/.test(name) ||
      name.split("/").some((part) => !part || part === "." || part === "..") ||
      encoder.encode(name).length > 65535
    )
      throw Error("Duplicate or invalid archive path. Check the volume before saving.");
    seen.add(key);
  }
  const { ZipWriter, BlobReader } = await import("@zip.js/zip.js/lib/zip-core-custom.js");
  signal.throwIfAborted();
  const destination = await open();
  try {
    const writer = new ZipWriter(destination, {
      level: 0,
      zip64: true,
      useWebWorkers: false,
      bufferedWrite: false,
      preventClose: true,
    });
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      await writer.add(file.name, new BlobReader(file.blob), { signal });
      progress?.(index + 1, files.length);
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
