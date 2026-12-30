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
  { code, corePath, langPath, gzip, image }: Input,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  async function run(action: string, payload: object, transfer: ArrayBuffer[] = []) {
    signal.throwIfAborted();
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
          if (signal.aborted || response?.action !== action) return;
          const { status, data } = response;
          if (status === "resolve") resolve(data);
          else if (status === "reject") failed();
          else if (status === "progress" && data?.status === "recognizing text")
            progress("Recognizing text " + Math.round(data.progress * 100) + "%");
        };
        try {
          worker.postMessage({ workerId: "local", jobId: action, action, payload }, transfer);
        } catch {
          failed();
        }
      });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  try {
    await run("load", { options: { lstmOnly: true, corePath } });
    await run("loadLanguage", {
      langs: code,
      options: { langPath, gzip, cacheMethod: "none", lstmOnly: true },
    });
    await run("initialize", { langs: code, oem: 1, config: {} }); // LSTM_ONLY
    await run("setParameters", { params: { tessedit_pageseg_mode: "11" } }); // SPARSE_TEXT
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
    worker.terminate();
  }
}
