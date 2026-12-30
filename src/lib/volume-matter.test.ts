import { strict as assert } from "node:assert";
import test from "node:test";
import { validateBackupPreferences } from "./backup-preferences.ts";
import { matterLines, validMatter } from "./volume-matter.ts";

test("text pages respect paragraphs, wrap long words and retain combining characters", () => {
  const lines = matterLines("A Book\n\nFrontispiece", (text) => text.length <= 6);
  assert.deepEqual(lines, ["A Book", "", "Fronti", "spiece"]);
  assert.deepEqual(
    matterLines("e\u0301e\u0301e\u0301", (text) => text.length <= 3),
    ["e\u0301", "e\u0301", "e\u0301"],
  );
});

test("text page validation permits legacy volumes and rejects malformed matter", () => {
  const check = (matter: unknown) =>
    validateBackupPreferences({
      "vitrine-studio-v1": JSON.stringify([
        { id: "v", shelfId: "s", title: "Title", items: [], matter },
      ]),
    });
  check(undefined);
  check({ front: "A title", back: "" });
  assert.ok(validMatter({ front: "A title", back: "End" }));
  for (const invalid of [
    null,
    [],
    { front: "Title" },
    { front: 42, back: "End" },
    { front: "A".repeat(361), back: "" },
    { front: "", back: "\n".repeat(16) },
    { front: "", back: "", external: "URL" },
  ]) {
    assert.throws(() => check(invalid), /vitrine-studio-v1/);
  }
});
