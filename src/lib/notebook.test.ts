import { strict as assert } from "node:assert";
import test from "node:test";
import {
  notebookMarkdown,
  noteSources,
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

test("stitched notes use durable original IDs in reading order", () => {
  const top = { id: "top" };
  const bottom = { id: "bottom" };
  const joined = { id:"join", originals:[top, bottom] };
  assert.deepEqual(noteSources(top), { leaves:["top"], joins:[] });
  assert.deepEqual(noteSources(joined), { leaves:["top","bottom"], joins:["join"] });
  assert.deepEqual(noteSources({ id:"outer", originals:[joined,{ id:"footer" }] }),
    { leaves:["top","bottom","footer"], joins:["outer","join"] });
});

test("stale edits and ambiguous note IDs cannot overwrite another observation", () => {
  const newer = { ...page, text: "Another tab" };
  let raw = JSON.stringify([newer]);
  const storage = {
    getItem: () => raw,
    setItem: (_key: string, value: string) => {
      raw = value;
    },
  };
  assert.throws(() => saveNote(storage, page.id, null, page));
  assert.throws(() => saveNote(storage, page.id, page, null));
  assert.deepEqual(readNotes(storage), [newer]);
  raw = JSON.stringify([newer, page]);
  assert.throws(() => saveNote(storage, page.id, page, newer));
  assert.deepEqual(readNotes(storage), [newer, page]);
});
