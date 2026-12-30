import { degrees } from "pdf-lib";
import { jpegOrientation } from "./jpeg-orientation.ts";

// Remove EXIF/XMP, Photoshop/IPTC, comments and data after the end marker.
// Keep color profiles, Adobe transforms and compressed scan bytes.
// pdf-lib parses JPEG headers from the start of the backing buffer.
export function publicationJpeg(bytes: Uint8Array) {
  let output: Uint8Array | undefined;
  let written = 0;
  let kept = 0;
  const orientation = jpegOrientation(bytes, (start, end) => {
    output ??= new Uint8Array(bytes.length);
    output.set(bytes.subarray(kept, start), written);
    written += start - kept;
    kept = end;
  });
  if (!output) return { data: bytes.byteOffset ? new Uint8Array(bytes) : bytes, orientation: 1 };
  output.set(bytes.subarray(kept), written);
  return { data: output.subarray(0, written + bytes.length - kept), orientation };
}

// PDF coordinates start at bottom left. Negative scales reflect an axis.
// Keep the camera transform inside the fitted, gutter-adjusted box.
export function orientPlacement(
  box: { x: number; y: number; width: number; height: number },
  orientation: number,
) {
  const { x, y, width: w, height: h } = box;
  switch (orientation) {
    case 2: return { ...box, x: x + w, width: -w };
    case 3: return { x: x + w, y: y + h, width: -w, height: -h };
    case 4: return { ...box, y: y + h, height: -h };
    case 5: return { x: x + w, y: y + h, width: -h, height: w, rotate: degrees(90) };
    case 6: return { x, y: y + h, width: h, height: w, rotate: degrees(-90) };
    case 7: return { x, y, width: -h, height: w, rotate: degrees(-90) };
    case 8: return { x: x + w, y, width: h, height: w, rotate: degrees(90) };
    default: return box;
  }
}
