// createImageBitmap cannot be interrupted. Let a cancelled caller leave
// immediately while retaining the physical slot until its bitmap settles.
// Keep at most one retry. The caller supplies the OCR timeout signal.
export function createOcrDecoder(read: (blob: Blob) => Promise<ImageBitmap>) {
  let active = false;
  let waiting: (() => void) | undefined;

  return function decode(blob: Blob, signal: AbortSignal) {
    return new Promise<ImageBitmap>((resolve, reject) => {
      signal.throwIfAborted();
      if (waiting) throw Error("An OCR image is already waiting to decode.");
      function cancel() {
        if (waiting === start) waiting = undefined;
        reject(signal.reason);
      }
      async function start() {
        active = true;
        try {
          const image = await read(blob);
          if (signal.aborted) image.close();
          else resolve(image);
        } catch (error) {
          reject(error);
        } finally {
          signal.removeEventListener("abort", cancel);
          const retry = waiting;
          waiting = undefined;
          active = false;
          retry?.();
        }
      }
      signal.addEventListener("abort", cancel, { once: true });
      if (active) waiting = start;
      else void start();
    });
  };
}
