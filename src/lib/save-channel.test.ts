import assert from "node:assert/strict";
import test from "node:test";
import { isSaveReady, readSaveFiles } from "./save-channel.ts";

test("a ready ping is recognized and a file list is not", () => {
  assert.equal(isSaveReady({ channel: "vitrine-save", type: "ready" }), true);
  assert.equal(isSaveReady({ channel: "vitrine-save", type: "files" }), false);
  assert.equal(isSaveReady(null), false);
});

test("a file handoff keeps names and blobs and rejects a path", () => {
  const blob = new Blob(["picture"], { type: "image/webp" });
  const handoff = readSaveFiles({
    channel: "vitrine-save",
    type: "files",
    label: "Chapter 10",
    files: [{ name: "001-plate.webp", blob }],
  });
  assert.equal(handoff?.label, "Chapter 10");
  assert.equal(handoff?.files.length, 1);
  assert.equal(handoff?.files[0]?.name, "001-plate.webp");
  assert.equal(readSaveFiles({
    channel: "vitrine-save",
    type: "files",
    label: "Chapter 10",
    files: [{ name: "../001-plate.webp", blob }],
  }), null);
});
