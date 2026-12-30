import { ExportIssue } from "./export-issue.ts";
export type Rotation = 90 | 180 | 270;

export function rotatePage(previous: Map<string, Rotation>, id: string, delta: 90 | -90) {
  const next = new Map(previous);
  const angle = ((next.get(id) ?? 0) + delta + 360) % 360;
  if (angle === 0) next.delete(id);
  else next.set(id, angle as Rotation);
  return next;
}

// Pixel margins in the unrotated original. Keep its dimensions so a
// differently sized replacement cannot silently inherit stale boundaries.
export type Crop = {
  width: number;
  height: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
};

export function validCrop(crop: Crop) {
  if (!crop || typeof crop !== "object" || Array.isArray(crop)) return false;
  const { width, height, top, bottom, left, right } = crop;
  return (
    Object.keys(crop).length === 6 &&
    [width, height, top, bottom, left, right].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) &&
    top + bottom < height &&
    left + right < width
  );
}

export function outputSize(
  image: { width: number; height: number },
  angle?: Rotation,
  crop?: Crop,
) {
  if (crop && (!validCrop(crop) || crop.width !== image.width || crop.height !== image.height))
    return null;
  const width = image.width - (crop ? crop.left + crop.right : 0);
  const height = image.height - (crop ? crop.top + crop.bottom : 0);
  return angle && angle !== 180 ? { width: height, height: width } : { width, height };
}

// Only the export gets a rendered still. Retain source files and placements.
// Use exact integer matrices to avoid resampling at quarter turns.
export async function editedStill(source: Blob, angle?: Rotation, crop?: Crop) {
  const image = await createImageBitmap(source);
  const canvas = document.createElement("canvas");
  try {
    if (image.width * image.height > 48_000_000 || Math.max(image.width, image.height) > 16384)
      throw new ExportIssue("This page is too large to edit. Reset its crop and rotation before exporting.");
    const size = outputSize(image, angle, crop);
    if (!size) throw new ExportIssue("This page changed. Review its crop before exporting.");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new ExportIssue("Image editing is unavailable in this browser.");
    if (angle === 90) ctx.setTransform(0, 1, -1, 0, canvas.width, 0);
    else if (angle === 180) ctx.setTransform(-1, 0, 0, -1, canvas.width, canvas.height);
    else if (angle === 270) ctx.setTransform(0, -1, 1, 0, 0, canvas.height);
    else if (angle !== undefined) throw new ExportIssue("Invalid page rotation.");
    if (crop) {
      const w = crop.width - crop.left - crop.right;
      const h = crop.height - crop.top - crop.bottom;
      ctx.drawImage(image, crop.left, crop.top, w, h, 0, 0, w, h);
    } else ctx.drawImage(image, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob?.size) throw new ExportIssue("Could not encode the edited image.");
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    image.close();
    canvas.width = canvas.height = 0;
  }
}
