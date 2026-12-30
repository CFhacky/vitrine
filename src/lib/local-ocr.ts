import { pieceBlob, savePageText, type Piece } from "./cabinet-store";
import { createOcrDecoder } from "./ocr-decode";
import { createChapterWorker, recognizeInWorker } from "./ocr-worker";
import { pageDigest } from "./page-digest";
import { addTextBox, type TextBox } from "./page-text";
import { readPart } from "./read-part";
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
const modelCopies = new WeakMap<File, ReturnType<typeof checkedModel>>();
export async function identifyModel(file?: File) {
  if (!file) return { code: "eng", label: "English", data: undefined };
  // A selection and all pages in its run share one check of one immutable
  // snapshot. A new File, even with the same name, must pass its own check.
  let check = modelCopies.get(file);
  if (!check) {
    check = checkedModel(file);
    modelCopies.set(file, check);
    // Do not keep a failed read if a removable drive reconnects.
    void check.catch(() => modelCopies.delete(file));
  }
  return { ...(await check) };
}

async function checkedModel(file: File) {
  if (file.size !== 1130365 && file.size !== 2294433)
    throw Error("Unrecognized OCR model. Choose fra.traineddata or spa.traineddata from tessdata_fast 4.1.0.");
  const data = new Blob([await readPart(file)]);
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

const decodeImage = createOcrDecoder((blob) => createImageBitmap(blob));

async function prepareImage(blob: Blob, signal: AbortSignal) {
  const canvas = document.createElement("canvas");
  let cancel: (() => void) | undefined;
  try {
    const image = await decodeImage(blob, signal);
    try {
      signal.throwIfAborted();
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
    // Match Tesseract's browser adapter. No worker or model URL is needed
    // while converting the bounded canvas to a PNG.
    const png = await new Promise<Blob>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      canvas.toBlob((value) => (value ? resolve(value) : reject(Error("Cannot prepare image."))));
    });
    return { png, width: canvas.width, height: canvas.height };
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    // Recognition only needs the encoded bytes and the dimensions.
    canvas.width = canvas.height = 0;
  }
}

export class NoPageTextError extends Error {}

function startWorker() {
  return new Worker(localAsset(workerUrl));
}

export function chapterRecognizer() {
  return createChapterWorker(startWorker);
}

export async function recognizePage(
  current: Piece,
  signal: AbortSignal,
  progress: (message: string) => void,
  model?: File,
  chapter?: ReturnType<typeof chapterRecognizer>,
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
  const stop = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  let selected: string | undefined;
  try {
    stop.throwIfAborted();
    const { png, width, height } = await prepareImage(blob, stop);
    stop.throwIfAborted();
    const bytes = new Uint8Array(await png.arrayBuffer());
    stop.throwIfAborted();
    const loading = "Loading local " + label + " model";
    if (!chapter) progress(loading);
    stop.throwIfAborted();
    selected = data ? URL.createObjectURL(data) : undefined;
    // Vite hashes the single English asset. Put the filename appended by
    // Tesseract's language loader in a fragment so it fetches exactly this file.
    // The core loader checks the last two characters, including Vite's dev query.
    const input = {
      code,
      corePath: localAsset(coreUrl) + "#local.js",
      langPath: (selected ?? localAsset(modelUrl)) + "#model",
      gzip: !selected,
      image: bytes,
    };
    const result = chapter
      ? await chapter.recognize(input, stop, progress, loading)
      : await recognizeInWorker(startWorker(), input, stop, progress);
    const boxes: TextBox[] = [];
    for (const block of result.blocks ?? [])
      for (const paragraph of block.paragraphs)
        for (const line of paragraph.lines)
          for (const word of line.words) {
            const { x0, y0, x1, y1 } = word.bbox;
            addTextBox(boxes, word.text, x0 / width, y0 / height, x1 / width, y1 / height);
          }
    stop.throwIfAborted();
    if (!boxes.length) throw new NoPageTextError("No " + label + " text found.");
    await savePageText(current, { digest: current.sourceDigest, source: "ocr", boxes }, stop);
  } finally {
    if (selected) URL.revokeObjectURL(selected);
  }
}
