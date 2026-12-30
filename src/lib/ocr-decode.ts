// createImageBitmap cannot be interrupted. Let a cancelled caller leave
// immediately while retaining the physical slot until its bitmap settles.
// Keep one retry per decoder. OCR and comparison own separate slots and
// timeouts. Clear each timer promptly during large comparison runs.
export function createBitmapDecoder(
  read: (blob: Blob) => Promise<ImageBitmap>,
  timeoutMs?: number,
) {
  let active = false;
  let waiting: (() => void) | undefined;

  return function decode(blob: Blob, signal: AbortSignal) {
    return new Promise<ImageBitmap>((resolve, reject) => {
      signal.throwIfAborted();
      if (waiting) throw Error("An image is already waiting to decode.");
      let stopped = false;
      const timer = timeoutMs
        ? setTimeout(
            () => stop(new DOMException("Image decode timed out.", "TimeoutError")),
            timeoutMs,
          )
        : undefined;
      function cleanup() {
        signal.removeEventListener("abort", cancel);
        clearTimeout(timer);
      }
      function stop(reason: unknown) {
        stopped = true;
        if (waiting === start) waiting = undefined;
        cleanup();
        reject(reason);
      }
      function cancel() {
        stop(signal.reason);
      }
      async function start() {
        active = true;
        try {
          const image = await read(blob);
          if (stopped) image.close();
          else resolve(image);
        } catch (error) {
          reject(error);
        } finally {
          cleanup();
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

export { createBitmapDecoder as createOcrDecoder };
