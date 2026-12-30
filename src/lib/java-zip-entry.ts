// Java ZipInputStream needs CRC and sizes in the local header for STORED.
// Recheck the streamed length and CRC for accidental drift before closing.
import {
  BlobReader,
  type CreateReadableOptions,
  type ZipWriter,
} from "@zip.js/zip.js/lib/zip-core-custom.js";
import crc32 from "jszip/lib/crc32.js";
import { ExportIssue } from "./export-issue.ts";
import type { NamedFile } from "./export-set.ts";
import { readPart } from "./read-part.ts";

class CheckedReader extends BlobReader {
  crc = 0;
  bytes = 0;
  override createReadable(options?: CreateReadableOptions) {
    return super.createReadable(options).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (part, controller) => {
          this.crc = crc32(part, this.crc);
          this.bytes += part.byteLength;
          controller.enqueue(part);
        },
      }),
    );
  }
}

export async function addJavaEntry(
  writer: ZipWriter<unknown>,
  { name, blob }: NamedFile,
  signal: AbortSignal,
) {
  const step = 64 * 1024;
  let crc = 0;
  for (let start = 0; start < blob.size; start += step) {
    signal.throwIfAborted();
    const end = Math.min(start + step, blob.size);
    const bytes = new Uint8Array(await readPart(blob, blob.slice(start, end), signal));
    signal.throwIfAborted();
    if (bytes.length !== end - start)
      throw new ExportIssue("Incomplete file read while preparing ZIP.");
    crc = crc32(bytes, crc);
  }
  signal.throwIfAborted();
  const reader = new CheckedReader(blob);
  await writer.add(name, reader, {
    signal,
    dataDescriptor: false,
    passThrough: true,
    compressionMethod: 0,
    uncompressedSize: blob.size,
    crc32: crc >>> 0,
  });
  signal.throwIfAborted();
  if (reader.bytes !== blob.size || reader.crc !== crc)
    throw new ExportIssue("Source changed after preflight. Check the original and retry.");
}
