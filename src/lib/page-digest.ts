/** SHA-256 over the original bytes, independent of filename and MIME metadata. */
export async function pageDigest(blob: Blob): Promise<string> {
  return digestBytes(await blob.arrayBuffer());
}

async function digestBytes(bytes: ArrayBuffer): Promise<string> {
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
  const bytes = await blob.arrayBuffer();
  if ((await digestBytes(bytes)) !== digest) throw Error(mismatch);
  return new Blob([bytes], { type: blob.type });
}
