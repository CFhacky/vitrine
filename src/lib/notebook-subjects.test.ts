import { strict as assert } from "node:assert";
import { test } from "node:test";
import { pageIndex } from "./page-targets.ts";
import { notebookSubjects, readThrough } from "./notebook-subjects.ts";

const series = {
  chapters: [
    { label: "Chapter 1", pieces: [{ id: "earlier" }, { id: "skipped" }] },
    { label: "Chapter 2", pieces: [{ id: "here" }, { id: "future" }] },
  ],
};
const seen = new Set(["earlier", "future", "elsewhere"]);
const note = (id: string, tags: string[]) => ({
  id,
  tags,
  text: id + " note",
  series: "Former name",
  chapter: "Earlier title",
  page: 42,
  changed: "",
});

test("Read-through index excludes skipped pages, later rereads and missing anchors", () => {
  assert.equal(readThrough(series, "missing", seen).size, 0);
  assert.equal(readThrough(undefined, "here", seen).size, 0);
  assert.deepEqual([...readThrough(series, "here", seen).keys()], ["earlier", "here"]);
  assert.deepEqual([...readThrough(series, "earlier", seen).keys()], ["earlier"]);
});

test("Subject grouping uses live page positions, folds duplicate tags and keeps distinct original notes", () => {
  const allowed = readThrough(series, "here", seen);
  const rows = notebookSubjects(
    [
      note("here", ["Tower"]),
      note("future", ["Tower", "Secret"]),
      note("elsewhere", ["Another series"]),
      note("skipped", ["Skipped"]),
      note("missing", ["Lost"]),
      note("bottom", ["Tower", "tower", " "]),
      note("top", ["TOWER"]),
    ],
    (id) => (id === "top" || id === "bottom" ? "earlier" : id),
    allowed,
  );
  assert.deepEqual(rows, [
    {
      tag: "Tower",
      references: [
        { id: "bottom", target: "earlier", text: "bottom note", chapter: "Chapter 1", page: 1 },
        { id: "top", target: "earlier", text: "top note", chapter: "Chapter 1", page: 1 },
        { id: "here", target: "here", text: "here note", chapter: "Chapter 2", page: 1 },
      ],
    },
  ]);
});

test("Ambiguous aliases across editions cannot reveal another edition's tag or override a visible page", () => {
  const allowed = readThrough(series, "here", seen);
  const base = {
    title: "Chapter 1",
    artist: "",
    notes: "",
    tags: [],
    sourcePage: "",
    imageUrl: "",
    host: "",
    savedAt: 0,
    width: 1,
    height: 1,
    mime: "image/png",
    bytes: 1,
    order: 1,
  };
  const first = { ...base, shelfId: "one", id: "earlier", joinedIds: ["old", "shared", "foreign"] };
  const other = { ...base, shelfId: "two", id: "foreign", relinkedIds: ["shared"] };
  const notes = [
    note("foreign", ["Spoiler"]),
    note("shared", ["Spoiler"]),
    note("here", ["Tower"]),
    note("old", ["Tower"]),
  ];
  for (const pages of [
    [first, other],
    [other, first],
  ]) {
    const groups = notebookSubjects(notes, pageIndex(pages), allowed);
    assert.deepEqual(
      groups.map((g) => g.tag),
      ["Tower"],
    );
    assert.deepEqual(
      groups[0].references.map((r) => [r.id, r.target]),
      [
        ["old", "earlier"],
        ["here", "here"],
      ],
    );
  }
});

test("Sparse subjects consult only tagged notes and retain reading order across identical labels", () => {
  const pages = Array.from({ length: 1000 }, (_, i) => ({ id: String(i) }));
  const allowed = readThrough(
    {
      chapters: [
        { label: "Interlude", pieces: pages.slice(0, 500) },
        { label: "Interlude", pieces: pages.slice(500) },
      ],
    },
    "999",
    new Set(["499", "500"]),
  );
  const notes = [note("999", ["Map"]), note("500", ["map"]), note("499", ["MAP"]), note("100", [])];
  let visits = 0;
  const groups = notebookSubjects(
    notes,
    (id) => {
      visits++;
      return id;
    },
    allowed,
  );
  assert.deepEqual(
    groups[0].references.map((r) => [r.id, r.page]),
    [
      ["499", 500],
      ["500", 1],
      ["999", 500],
    ],
  );
  assert.equal(visits, 3);
});
