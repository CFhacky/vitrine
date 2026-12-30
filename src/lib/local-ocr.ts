import { pieceBlob, savePageText, type Piece } from "./cabinet-store";
import { pageDigest } from "./page-digest";
import { addTextBox, type TextBox } from "./page-text";
import workerUrl from "tesseract.js/dist/worker.min.js?url";
import coreUrl from "tesseract.js-core/tesseract-core-lstm.wasm.js?url";
import modelUrl from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url";

function localAsset(path: string) {
  const url = new URL(path, document.baseURI);
  if (url.origin !== location.origin) throw Error("OCR requires local assets.");
  return url.href;
}

// The optional files are the uncompressed tessdata_fast 4.1.0 releases.
// Pin bytes before handing the model to the worker and never use its filename
// as a language identifier, URL or cache key.
const modelCopies = new WeakMap<File, Blob>();
export async function identifyModel(file?: File) {
  if (!file) return { code: "eng", label: "English", data: undefined };
  // Read removable media once. The worker receives the same bytes we checked.
  if (file.size !== 1130365 && file.size !== 2294433)
    throw Error("Unrecognized OCR model. Choose fra.traineddata or spa.traineddata from tessdata_fast 4.1.0.");
  // Reuse the UI selection snapshot for recognition, even if the source
  // drive disappears. The weak key allows a dismissed file to be collected.
  const data = modelCopies.get(file) ?? new Blob([await file.arrayBuffer()]);
  modelCopies.set(file, data);
  const digest = await pageDigest(data);
  if (
    file.size === 1130365 &&
    digest === "ced037562e8c80c13122dece28dd477d399af80911a28791a66a63ac1e3445ca"
  )
    return { code: "fra", label: "French", data };
  if (
    file.size === 2294433 &&
    digest === "6f2e04d02774a18f01bed44b1111f2cd7f3ba7ac9dc4373cd3f898a40ea6b464"
  )
    return { code: "spa", label: "Spanish", data };
  throw Error(
    "Unrecognized OCR model. Choose fra.traineddata or spa.traineddata from tessdata_fast 4.1.0.",
  );
}

export async function recognizePage(
  current: Piece,
  signal: AbortSignal,
  progress: (message: string) => void,
  model?: File,
) {
  signal.throwIfAborted();
  const blob = pieceBlob(current.id);
  if (!blob || !current.sourceDigest || (await pageDigest(blob)) !== current.sourceDigest)
    throw Error(
      "Verify this image before recognizing text. The checksum is missing or does not match.",
    );
  if (current.pageText?.source === "pdf" && current.pageText.digest === current.sourceDigest)
    throw Error("This page already contains PDF text.");
  signal.throwIfAborted();
  const { code, label, data } = await identifyModel(model);
  signal.throwIfAborted();
  progress("Preparing image");
  const canvas = document.createElement("canvas");
  const image = await createImageBitmap(blob);
  try {
    if (image.width * image.height > 48_000_000)
      throw Error("OCR supports pages up to 48 megapixels.");
    const scale = Math.min(
      1,
      3000 / Math.max(image.width, image.height),
      Math.sqrt(8_000_000 / (image.width * image.height)),
    );
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("Cannot prepare image.");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }
  signal.throwIfAborted();
  progress("Loading local " + label + " model");
  const { createWorker, OEM, PSM } = await import("tesseract.js");
  signal.throwIfAborted();
  const stop = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  let rejectJob!: (reason: unknown) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectJob = reject;
  });
  const abort = () => rejectJob(stop.reason);
  stop.addEventListener("abort", abort, { once: true });
  // Vite hashes the single English asset. Put the filename appended by the
  // Tesseract language loader in a URL fragment so it fetches exactly this file.
  // The core loader checks the last two characters, including Vite's dev query.
  const selected = data ? URL.createObjectURL(data) : undefined;
  const pending = createWorker(code, OEM.LSTM_ONLY, {
    workerPath: localAsset(workerUrl),
    corePath: localAsset(coreUrl) + "#local.js",
    langPath: (selected ?? localAsset(modelUrl)) + "#model",
    gzip: !selected,
    workerBlobURL: false,
    cacheMethod: "none",
    errorHandler: () => rejectJob(Error("Local OCR failed.")),
    logger: ({ status, progress: fraction }) => {
      if (!stop.aborted && status === "recognizing text")
        progress("Recognizing text " + Math.round(fraction * 100) + "%");
    },
  });
  try {
    const worker = await Promise.race([pending, failure]);
    await Promise.race([worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT }), failure]);
    const result = await Promise.race([worker.recognize(canvas, {}, { blocks: true }), failure]);
    const boxes: TextBox[] = [];
    for (const block of result.data.blocks ?? [])
      for (const paragraph of block.paragraphs)
        for (const line of paragraph.lines)
          for (const word of line.words) {
            const { x0, y0, x1, y1 } = word.bbox;
            addTextBox(
              boxes,
              word.text,
              x0 / canvas.width,
              y0 / canvas.height,
              x1 / canvas.width,
              y1 / canvas.height,
            );
          }
    stop.throwIfAborted();
    if (!boxes.length) throw Error("No " + label + " text found.");
    await savePageText(current, { digest: current.sourceDigest, source: "ocr", boxes }, stop);
  } finally {
    if (selected) URL.revokeObjectURL(selected);
    stop.removeEventListener("abort", abort);
    void pending.then((worker) => worker.terminate()).catch(() => {});
    canvas.width = canvas.height = 0;
  }
}
