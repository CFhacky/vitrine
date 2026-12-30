import { strict as assert } from "node:assert";
import { test } from "node:test";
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
