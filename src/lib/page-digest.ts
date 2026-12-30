import { readPart } from "./read-part.ts";

/** SHA-256 over the original bytes, independent of filename and MIME metadata. */
export async function pageDigest(blob: Blob): Promise<string> {
  return digestBytes(await readPart(blob));
}

export async function digestBytes(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// WebKit can leave a rewritten IndexedDB Blob unreadable after reload.
// Neither slice() nor new Blob([blob]) detaches its file backing. Reuse
// the bytes read for checksum verification to make an independent copy.
export async function checkedBlob(
  blob: Blob,
  digest: string,
  mismatch = "Source checksum does not match.",
): Promise<Blob> {
  const bytes = await readPart(blob);
  if ((await digestBytes(bytes)) !== digest) throw Error(mismatch);
  return new Blob([bytes], { type: blob.type });
}

// WebKit can invalidate a previously readable IndexedDB file as soon as
// its owning record changes. Unknown browser engines take the safe path.
// Avoid duplicating a full cabinet on verified Blink and Gecko desktops
// and in Node, where the desktop export is built from owned buffers.
export function detachStoredBlobs() {
  if (typeof window === "undefined") return false;
  // A compatibility UA may advertise Chrome or Firefox on WebKit, and
  // privacy settings can hide the vendor. Require a second engine signal
  // before skipping the copy. Uncertain profiles favor retention.
  if (/Chrome\//.test(navigator.userAgent) && navigator.vendor === "Google Inc.") return false;
  if (/Firefox\//.test(navigator.userAgent) && globalThis.CSS?.supports("-moz-appearance", "none"))
    return false;
  return true;
}
