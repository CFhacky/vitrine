// A selected File can live on a disconnected or stalled volume. Unlike
// Blob.arrayBuffer(), FileReader can stop a pending read. Keep ordinary
// in-memory blobs and server-side verification on their existing path.
export function readPart(file: Blob, part: Blob, signal?: AbortSignal) {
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
