import { strict as assert } from "node:assert";
import test from "node:test";
import {
  notebookMarkdown,
  readNotes,
  saveNote,
  parseTags,
  type ReadingNote,
} from "./notebook.ts";

const page: ReadingNote = {
  id: "abc",
  series: "A <title>",
  chapter: "Chapter 12.5",
  page: 8,
  text: "Line one\nLine two",
  tags: ["tower", "night"],
  changed: "2026-12-30",
};

test("tag normalization retains first spelling and strips empty values", () => {
  assert.deepEqual(parseTags("#Tower, tower, #, night sky ,"), [
    "Tower",
    "night sky",
  ]);
});

test("editing, removing and reloading notes preserves other entries", () => {
  let raw: string | null = null;
  const storage = {
    getItem: () => raw,
    setItem: (_k: string, v: string) => {
      raw = v;
    },
  };
  saveNote(storage, "abc", page);
  saveNote(storage, "def", { ...page, id: "def" });
  saveNote(storage, "abc", { ...page, text: "Edited" });
  assert.equal(readNotes(storage)[0].text, "Edited");
  assert.deepEqual(
    saveNote(storage, "abc", null).map((n) => n.id),
    ["def"],
  );
  raw = "invalid";
  assert.throws(() => saveNote(storage, "abc", page));
  assert.equal(raw, "invalid");
});

test("Markdown cites the page ID and keeps multiline text together", () => {
  const md = notebookMarkdown([page]);
  assert.match(md, /Chapter 12\.5 \/ p\. 8/);
  assert.ok(md.includes("Vitrine page ID abc"));
  assert.ok(md.includes("> Line one\n> Line two"));
  assert.ok(!md.includes("<title>"));
});
