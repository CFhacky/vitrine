import type { Page } from "tesseract.js";

type Input = {
  code: string;
  corePath: string;
  langPath: string;
  gzip: boolean;
  // The worker takes ownership of a complete, dedicated PNG buffer.
  image: Uint8Array;
};

// Tesseract.js 7.0.0's createWorker only exposes terminate() after
// initialization. Own the existing bundled worker from the first message,
// including while its language request is pending. Recheck this protocol
// against the pinned worker and the offline OCR fixture on every upgrade.
export async function recognizeInWorker(
  worker: Worker,
  input: Input,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  try {
    return await processImage(worker, input, signal, progress, 0);
  } finally {
    worker.terminate();
  }
}

// A chapter owns its model and one serial worker. Periodically release the
// WASM heap even when a very large page precedes many small ones.
export function createChapterWorker(start: () => Worker) {
  let worker: Worker | undefined;
  let count = 0;
  let language: string | undefined;
  let busy = false;
  const lifetime = new AbortController();
  function release() {
    if (worker) {
      worker.onerror = worker.onmessageerror = null;
      worker.terminate();
    }
    worker = undefined;
    count = 0;
  }
  return {
    close() {
      lifetime.abort();
      release();
    },
    async recognize(input: Input, signal: AbortSignal, progress: (message: string) => void) {
      if (busy) throw Error("Recognition is already running.");
      if (language && language !== input.code) throw Error("OCR language changed.");
      const stop = AbortSignal.any([signal, lifetime.signal]);
      stop.throwIfAborted();
      busy = true;
      try {
        language = input.code;
        worker ??= start();
        const result = await processImage(worker, input, stop, progress, count);
        stop.throwIfAborted();
        if (++count === 8) release();
        else {
          // Between pages the caller may be saving a layer or preparing
          // the next image. Do not leak late diagnostics or reuse a dead
          // worker. The next page must load its model from scratch.
          const idle = worker;
          const retire = (event: Event) => {
            event.preventDefault();
            if (worker === idle && !busy) release();
          };
          idle.onerror = retire;
          idle.onmessageerror = retire;
        }
        return result;
      } catch (error) {
        release();
        throw error;
      } finally {
        busy = false;
      }
    },
  };
}

async function processImage(
  worker: Worker,
  { code, corePath, langPath, gzip, image }: Input,
  signal: AbortSignal,
  progress: (message: string) => void,
  index: number,
) {
  async function run(action: string, payload: object, transfer: ArrayBuffer[] = []) {
    signal.throwIfAborted();
    const jobId = action + "-" + index;
    let abort!: () => void;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const failed = () => reject(Error("Local OCR failed."));
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        worker.onerror = (event) => {
          // Keep worker diagnostics out of the page's uncaught error channel.
          event.preventDefault();
          failed();
        };
        worker.onmessageerror = failed;
        worker.onmessage = ({ data: response }) => {
          if (signal.aborted || response?.action !== action || response.jobId !== jobId) return;
          const { status, data } = response;
          if (status === "resolve") resolve(data);
          else if (status === "reject") failed();
          else if (status === "progress" && data?.status === "recognizing text")
            progress("Recognizing text " + Math.round(data.progress * 100) + "%");
        };
        try {
          worker.postMessage({ workerId: "local", jobId, action, payload }, transfer);
        } catch {
          failed();
        }
      });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  try {
    if (!index) {
      await run("load", { options: { lstmOnly: true, corePath } });
      await run("loadLanguage", {
        langs: code,
        options: { langPath, gzip, cacheMethod: "none", lstmOnly: true },
      });
      await run("initialize", { langs: code, oem: 1, config: {} }); // LSTM_ONLY
      await run("setParameters", { params: { tessedit_pageseg_mode: "11" } }); // SPARSE_TEXT
    }
    // Avoid cloning a full PNG on the main thread. A partial view may have
    // unrelated bytes on either side, so copy just that range before sending.
    const buffer =
      image.buffer instanceof ArrayBuffer && image.byteLength === image.buffer.byteLength
        ? image.buffer
        : new Uint8Array(image).buffer;
    return (await run(
      "recognize",
      { image: new Uint8Array(buffer), options: {}, output: { blocks: true } },
      [buffer],
    )) as Page;
  } finally {
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
  }
}
