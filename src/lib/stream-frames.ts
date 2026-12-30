export type ImageFrameHeader = {
  index: number;
  url: string;
  mime: string;
  byteLength: number;
  error?: string;
};

export type ImageFrame = {
  header: ImageFrameHeader;
  bytes: Uint8Array;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Encode `[4-byte headerLenBE][UTF-8 JSON header][image bytes]`. */
export function encodeImageFrame(header: ImageFrameHeader, bytes: Uint8Array = new Uint8Array(0)): Uint8Array {
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + headerBytes.length + bytes.length);
  new DataView(out.buffer).setUint32(0, headerBytes.length, false);
  out.set(headerBytes, 4);
  if (bytes.length > 0) out.set(bytes, 4 + headerBytes.length);
  return out;
}

// Match downloadPublicImage. Reject invalid lengths before allocating a body.
const maxBody = 12 * 1024 * 1024;

function decodeHeader(bytes: Uint8Array): ImageFrameHeader {
  let header: ImageFrameHeader;
  try {
    header = JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new Error("Invalid chapter stream header.");
  }
  if (
    !header ||
    !Number.isSafeInteger(header.index) ||
    header.index < 0 ||
    typeof header.url !== "string" ||
    typeof header.mime !== "string" ||
    (header.error !== undefined && typeof header.error !== "string") ||
    !Number.isSafeInteger(header.byteLength) ||
    header.byteLength < 0 ||
    header.byteLength > maxBody
  )
    throw new Error("Invalid chapter stream header.");
  return header;
}

/** Incrementally decode complete frames, preserving source indices and arrival order. */
export async function* readImageFrames(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<ImageFrame> {
  const reader = stream.getReader();
  let chunk: Uint8Array | undefined;
  let offset = 0;
  let ended = false;
  let released = false;

  function release() {
    if (released) return;
    released = true;
    // A stopped import must stop the producer too. A disconnected producer
    // may reject cancellation, which must not mask a framing error or abort.
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  // Copy each input byte once, directly into its final field. The unread
  // suffix may contain more frames, or just part of the next size prefix.
  async function fill(target: Uint8Array, allowEnd = false) {
    let written = 0;
    while (written < target.length) {
      signal?.throwIfAborted();
      if (!chunk) {
        const result = await reader.read();
        signal?.throwIfAborted();
        if (result.done) {
          ended = true;
          if (allowEnd && written === 0) return false;
          throw new Error("Chapter stream ended mid-frame.");
        }
        chunk = result.value;
        offset = 0;
      }
      const count = Math.min(target.length - written, chunk.length - offset);
      target.set(count === chunk.length ? chunk : chunk.subarray(offset, offset + count), written);
      offset += count;
      written += count;
      if (offset === chunk.length) chunk = undefined;
    }
    return true;
  }

  signal?.addEventListener("abort", release, { once: true });
  try {
    const prefix = new Uint8Array(4);
    const size = new DataView(prefix.buffer);
    while (await fill(prefix, true)) {
      const length = size.getUint32(0, false);
      if (!length || length > 64 * 1024) throw new Error("Invalid chapter stream header.");
      const json = new Uint8Array(length);
      await fill(json);
      signal?.throwIfAborted();
      const header = decodeHeader(json);
      const bytes = new Uint8Array(header.byteLength);
      await fill(bytes);
      signal?.throwIfAborted();
      yield { header, bytes };
    }
  } finally {
    signal?.removeEventListener("abort", release);
    release();
  }
}
