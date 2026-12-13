import assert from "node:assert/strict";
import test from "node:test";
import { isSaveReady, readSaveFiles } from "./save-channel.ts";

test("a ready ping is recognized and a file list is not", () => {
  assert.equal(isSaveReady({ channel: "vitrine-save", type: "ready" }), true);
  assert.equal(isSaveReady({ channel: "vitrine-save", type: "files" }), false);
  assert.equal(isSaveReady(null), false);
});

test("a file handoff allows safe nested archive paths and rejects traversal", () => {
  const blob = new Blob(["picture"], { type: "image/webp" });
  const handoff = readSaveFiles({
    channel: "vitrine-save",
    type: "files",
    label: "Chapter 10",
    files: [
      { name: "001-plate.webp", blob },
      { name: "Record-of-Ragnarok/Chapter-010/001.jpg", blob },
    ],
  });
  assert.equal(handoff?.label, "Chapter 10");
  assert.equal(handoff?.files.length, 2);
  assert.equal(handoff?.files[1]?.name, "Record-of-Ragnarok/Chapter-010/001.jpg");

  for (const bad of ["../001.jpg", "a/../b.jpg", "/abs/001.jpg", "a\\b.jpg", "a//b.jpg", "./001.jpg"]) {
    assert.equal(
      readSaveFiles({
        channel: "vitrine-save",
        type: "files",
        label: "Chapter 10",
        files: [{ name: bad, blob }],
      }),
      null,
      `expected rejection for ${bad}`,
    );
  }
});
