import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { cbzStored } from "./export-set.ts";

test("classic CBZ builds the directory without a directory-sized typed array", async () => {
  const page = new Blob([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgBAAAAwACS/Xd6gAAAABJRU5ErkJggg==",
      "base64",
    ),
  ]);
  const pages = Array.from({ length: 512 }, (_, i) => ({
    name: "Café-墨/" + String(i).padStart(4, "0") + "-" + "a".repeat(112) + ".png",
    blob: page,
  }));
  // Each payload is tiny. Only concatenating directory records can exceed
  // the largest possible single central header (46 bytes + a UTF-8 name).
  const original = globalThis.Uint8Array;
  let largest = 0;
  let archive: Blob;
  try {
    globalThis.Uint8Array = new Proxy(original, {
      construct(target, args) {
        const part = Reflect.construct(target, args) as Uint8Array;
        largest = Math.max(largest, part.byteLength);
        return part;
      },
    });
    archive = await cbzStored(pages);
  } finally {
    globalThis.Uint8Array = original;
  }
  assert.ok(largest <= 46 + 65535, "Allocated a " + largest + "-byte array.");
  // Exact archive bytes produced by the original classic writer on cfa27e9.
  const bytes = Buffer.from(await archive.arrayBuffer());
  assert.equal(bytes.readUInt32LE(bytes.length - 10), 90624);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "5b616d2324ad5c51e1fac500da419857bb6ad9163fb519ceff3371a4bec46088",
  );
});
