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
const textDecoder = new TextDecoder();

/** Encode `[4-byte headerLenBE][UTF-8 JSON header][image bytes]`. */
export function encodeImageFrame(header: ImageFrameHeader, bytes: Uint8Array = new Uint8Array(0)): Uint8Array {
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + headerBytes.length + bytes.length);
  new DataView(out.buffer).setUint32(0, headerBytes.length, false);
  out.set(headerBytes, 4);
  if (bytes.length > 0) out.set(bytes, 4 + headerBytes.length);
  return out;
}

/** Incrementally decode image frames from a byte stream regardless of network chunk boundaries. */
export async function* readImageFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<ImageFrame> {
  const reader = stream.getReader();
  let buffer: Uint8Array = new Uint8Array(0);

  const append = (chunk: Uint8Array) => {
    if (buffer.length === 0) {
      buffer = chunk;
      return;
    }
    const merged = new Uint8Array(buffer.length + chunk.length);
    merged.set(buffer, 0);
    merged.set(chunk, buffer.length);
    buffer = merged;
  };

  try {
    while (true) {
      while (buffer.length >= 4) {
        const headerLen = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, false);
        if (headerLen <= 0 || headerLen > 64 * 1024) {
          throw new Error("Invalid chapter stream header.");
        }
        if (buffer.length < 4 + headerLen) break;
        const headerJson = textDecoder.decode(buffer.subarray(4, 4 + headerLen));
        const header = JSON.parse(headerJson) as ImageFrameHeader;
        const bodyLen = Math.max(0, header.byteLength || 0);
        const frameTotal = 4 + headerLen + bodyLen;
        if (buffer.length < frameTotal) break;
        const bytes = buffer.slice(4 + headerLen, frameTotal);
        buffer = buffer.subarray(frameTotal);
        yield { header, bytes };
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) append(value);
    }
    if (buffer.length > 0) {
      throw new Error("Chapter stream ended mid-frame.");
    }
  } finally {
    reader.releaseLock();
  }
}
