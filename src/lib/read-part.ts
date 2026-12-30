// A selected File can live on a disconnected or stalled volume. Unlike
// Blob.arrayBuffer(), FileReader can stop a pending read. Keep ordinary
// in-memory blobs and server-side verification on their existing path.
function loadPart(file: Blob, part: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (
    !signal ||
    typeof FileReader === "undefined" ||
    typeof File === "undefined" ||
    !(file instanceof File)
  )
    return part.arrayBuffer();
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
export async function readPart(file: Blob, part: Blob = file, signal?: AbortSignal) {
  try {
    return await loadPart(file, part, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const missing = error instanceof DOMException && error.name === "NotFoundError";
    throw new DOMException(
      "Could not read the file. Check that it is available and try again.",
      missing ? "NotFoundError" : "NotReadableError",
    );
  }
}
