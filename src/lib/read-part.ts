// A selected File can live on a disconnected or stalled volume. Unlike
// Blob.arrayBuffer(), FileReader can stop a pending read. Keep ordinary
// in-memory blobs and server-side verification on their existing path.
function loadPart(file: Blob, part: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (typeof File === "undefined" || !(file instanceof File)) return part.arrayBuffer();
  return loadBlob(part, signal);
}

// The browser can also back an IndexedDB Blob with disk storage. Use this
// explicitly for cabinet export so Stop works during an original image read.
function loadBlob(part: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!signal || typeof FileReader === "undefined") return part.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    const stop = () => {
      // An empty or already completed reader need not emit an abort event.
      reject(signal.reason);
      reader.abort();
    };
    reader.onloadend = () => {
      signal.removeEventListener("abort", stop);
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(reader.error ?? new DOMException("File read failed.", "NotReadableError"));
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      reader.readAsArrayBuffer(part);
    } catch (error) {
      signal.removeEventListener("abort", stop);
      reject(error);
    }
  });
}

// File errors can contain private paths, even on IndexedDB-backed blobs.
// Preserve explicit cancellation and the missing-file distinction, but never
// forward the platform's message, path, or attached source to a status region.
export function readPart(file: Blob, part: Blob = file, signal?: AbortSignal) {
  return safeRead(() => loadPart(file, part, signal), signal);
}

export function readBlob(part: Blob, signal?: AbortSignal) {
  return safeRead(() => loadBlob(part, signal), signal);
}

async function safeRead(read: () => Promise<ArrayBuffer>, signal?: AbortSignal) {
  try {
    return await read();
  } catch (error) {
    signal?.throwIfAborted();
    const missing = error instanceof DOMException && error.name === "NotFoundError";
    throw new DOMException(
      "Could not read the file. Check that it is available and try again.",
      missing ? "NotFoundError" : "NotReadableError",
    );
  }
}
