// Pure renderer. A shell may supply verified page blobs by ordinal, but this
// module has no filesystem, IPC or network access. It owns the supplied canvas.
type ReadPage = (ordinal: number, signal: AbortSignal) => Promise<Blob>;

export function createOfflineRenderer(canvas: HTMLCanvasElement, read: ReadPage) {
  const context = canvas.getContext("2d");
  if (!context) throw Error("Canvas unavailable.");
  let active: AbortController | undefined;
  let disposed = false;
  let tail = Promise.resolve();

  function cancel() {
    active?.abort();
    active = undefined;
    // Drop the old backing store as well as clearing stale pixels.
    canvas.width = canvas.height = 0;
  }

  const paint = async (ordinal: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const blob = await read(ordinal, signal);
    signal.throwIfAborted();
    const image = await createImageBitmap(blob);
    try {
      // Decoding is not abortable. Never display a late result after
      // changing pages or closing the book.
      signal.throwIfAborted();
      const { width, height } = image;
      if (!width || !height || width * height > 48_000_000) throw Error("Unsupported image size.");
      // Limit this preview to a 4096px edge, retaining the original pixels on disk.
      const scale = Math.min(1, 4096 / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    } finally {
      image.close();
    }
  };

  return {
    async show(ordinal: number) {
      if (disposed) throw Error("Offline renderer closed.");
      // A rejected turn supersedes the last page too. Clear its pixels
      // and prevent a pending decode from painting after the error.
      cancel();
      if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw Error("Invalid page number.");
      const task = new AbortController();
      active = task;
      // A new turn supersedes any queued turn. Serialize physical reads
      // and decodes so a burst of input cannot accumulate open bitmaps.
      const work = tail.then(() => paint(ordinal, task.signal));
      tail = work.catch(() => {});
      try {
        await work;
      } catch (error) {
        task.signal.throwIfAborted();
        throw error;
      } finally {
        if (active === task) active = undefined;
      }
    },
    cancel,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancel();
    },
  };
}
