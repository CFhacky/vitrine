import { strict as assert } from "node:assert";
import test from "node:test";
import { readBlob, readPart } from "./read-part.ts";
import { checkedBlob, pageDigest } from "./page-digest.ts";

test("verified copies read once and preserve original bytes and MIME type", async () => {
  const bytes = new Uint8Array([0, 255, 127, 8]);
  const digest = await pageDigest(new Blob([bytes]));
  let reads = 0;
  class Source extends Blob {
    override async arrayBuffer() {
      reads++;
      return bytes.buffer;
    }
  }
  const source = new Source([bytes], { type: "image/png" });
  const copy = await checkedBlob(source, digest);
  assert.notEqual(copy, source);
  assert.equal(copy.type, source.type);
  bytes.fill(0);
  assert.equal(await pageDigest(copy), digest);
  assert.equal(reads, 1);
  await assert.rejects(checkedBlob(source, digest), /checksum/);
  await assert.rejects(checkedBlob(source, digest, "Page changed."), { message: "Page changed." });
});

test("verified copies propagate unreadable source errors", async () => {
  class Missing extends Blob {
    override async arrayBuffer(): Promise<ArrayBuffer> {
      throw new DOMException("Unreadable source", "NotFoundError");
    }
  }
  await assert.rejects(checkedBlob(new Missing(), "0".repeat(64)), { name: "NotFoundError" });
});

test("file reads keep private paths out of status text without changing cancellation", async () => {
  const secret = "private-fixture/user/images/source.pdf";
  const file = new File(["data"], "source.pdf");
  for (const error of [new Error(secret), new DOMException(secret, "SecurityError")]) {
    file.arrayBuffer = async () => { throw error; };
    for (const action of [
      () => readPart(file, file),
      () => pageDigest(file),
      () => checkedBlob(file, "0".repeat(64)),
    ]) {
      await assert.rejects(action, {
        name: "NotReadableError",
        message: "Could not read the file. Check that it is available and try again.",
      });
    }
  }
  const controller = new AbortController();
  file.arrayBuffer = async () => {
    controller.abort();
    throw Error(secret);
  };
  await assert.rejects(readPart(file, file, controller.signal), { name: "AbortError" });
});

test("an export read hides storage paths and retains the exact stop reason", async () => {
  const path = "private-fixture/volume/original.png";
  const blob = new Blob(["page"]);
  const message = "Could not read the file. Check that it is available and try again.";
  for (const name of ["NotFoundError", "NotReadableError", "SecurityError"]) {
    blob.arrayBuffer = async () => {
      throw new DOMException(path, name);
    };
    await assert.rejects(readBlob(blob), {
      name: name === "NotFoundError" ? name : "NotReadableError",
      message,
    });
  }
  const stop = new AbortController();
  const reason = new DOMException("Stopped by reader", "AbortError");
  let reads = 0;
  blob.arrayBuffer = async () => {
    reads++;
    stop.abort(reason);
    throw new Error(path);
  };
  await assert.rejects(readBlob(blob, stop.signal), (error) => error === reason);
  await assert.rejects(readBlob(blob, stop.signal), (error) => error === reason);
  assert.equal(reads, 1);
});
