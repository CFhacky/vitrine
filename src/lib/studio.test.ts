import { strict as assert } from "node:assert";
import test from "node:test";
import type { Chapter, Series } from "./library.ts";
import { addChapters, moveChapter, movePage, newVolume, readVolumes, resolveVolume, setPageOrder } from "./studio.ts";

const chapter = (key: string, count: number) => ({
  key, label: "Chapter " + key, shelfId:"s", pieces: Array(count).fill({}),
}) as Chapter;
const chapters=[chapter("12",2),chapter("12.5",3),chapter("13",1)];
const series={shelfId:"s",name:"Orchid",chapters} as Series;
const draft=addChapters(newVolume(series),chapters);

test("Studio retains exact custom order and recalculates pagination after chapter repair",()=>{
  const moved=moveChapter(draft,1,-1);
  const [project]=readVolumes(JSON.stringify([{...moved,id:"test"}]));
  const result=resolveVolume(project,series);
  assert.deepEqual(result.chapters.map(ch=>ch.key),["12.5","12","13"]);
  assert.deepEqual(result.rows.map(r=>r.page),[1,4,6]);
  assert.equal(result.pages,6);
  assert.equal(resolveVolume(project,{...series,chapters:[chapter("12",3),...chapters.slice(1)]}).pages,7);
  assert.deepEqual(draft.items.map(c=>c.key),["12","12.5","13"]);
});
test("Studio rejects invalid saved structures and avoids mixed or duplicate selections",()=>{
  assert.throws(()=>readVolumes("not JSON"));
  assert.throws(()=>readVolumes('[{"id":"a"}]'));
  assert.deepEqual(addChapters(draft,[...chapters,{...chapter("14",2),shelfId:"other"}]),draft);
  assert.equal(moveChapter(draft,0,-1),draft);
});
test("missing releases block volume export instead of silently falling out",()=>{
  const incomplete=resolveVolume(draft,{...series,chapters:chapters.slice(1)});
  assert.equal(incomplete.missing,1);
  assert.deepEqual(incomplete.chapters,[]);
  assert.equal(resolveVolume(draft).missing,3);
});

const placed = (ids: string[]) => {
  const ch = chapter("12", ids.length);
  ch.pieces = ids.map((id, order) => ({ id, order, title: "Image " + (order + 1) }) as Chapter["pieces"][number]);
  return ch;
};
const original = placed(["a", "b", "c"]);
const custom = setPageOrder(draft, original, ["c", "a", "b"]);
const withPages = (ch: Chapter) => ({ ...series, chapters: [ch, ...chapters.slice(1)] });

test("contact sheet moves preserve every page and reject out-of-bounds destinations", () => {
  const ids = ["a", "b", "c"];
  assert.deepEqual(movePage(ids, 2, 0), ["c", "a", "b"]);
  assert.deepEqual(movePage(ids, 0, 2), ["b", "c", "a"]);
  for (const pos of [-1, 3, 0.5, NaN]) {
    assert.equal(movePage(ids, pos, 0), ids);
    assert.equal(movePage(ids, 1, pos), ids);
  }
  assert.deepEqual(ids, ["a", "b", "c"]);
});

test("Studio keeps page IDs through a save, chapter move and repair without altering the library", () => {
  const [saved] = readVolumes(JSON.stringify([{ ...moveChapter(custom, 0, 1), id: "v" }]));
  const repaired = placed(["a", "b", "c"]);
  repaired.pieces[2].title = "Repaired";
  const result = resolveVolume(saved, withPages(repaired));
  assert.deepEqual(result.chapters[1].pieces.map(p => p.id), ["c", "a", "b"]);
  assert.equal(result.chapters[1].pieces[0].title, "Repaired");
  assert.deepEqual(repaired.pieces.map(p => p.id), ["a", "b", "c"]);
  assert.deepEqual(result.rows.map(row => row.page), [1, 4, 7]);
  assert.equal(draft.items[0].pageOrder, undefined);
  assert.deepEqual(setPageOrder(custom, original, ["a", "b", "c"]), draft);
});

test("added, missing, duplicated or swapped IDs require review before export", () => {
  for (const ids of [["a","b","c","d"], ["a","b"], ["a","b","b"], ["a","c","d"]]) {
    const changed = placed(ids);
    const result = resolveVolume(custom, withPages(changed));
    assert.equal(result.conflicts, 1);
    assert.equal(result.missing, 0);
    assert.equal(result.rows[0].source, changed);
    assert.deepEqual(result.chapters, []);
    assert.throws(() => setPageOrder(custom, changed, ["a","b","c"]));
  }
});

test("legacy volumes follow additions and malformed page orders fail backup preflight", async () => {
  const { validateBackupPreferences } = await import("./backup-preferences.ts");
  assert.equal(resolveVolume(draft, withPages(placed(["a","b","c","d"]))).pages, 8);
  for (const pageOrder of [null, 42, "a", [], ["a", "a"], [" "], ["a", 1]]) {
    const raw = JSON.stringify([{ ...draft, id: "v", items: [{ ...draft.items[0], pageOrder }] }]);
    assert.throws(() => readVolumes(raw), /Invalid Studio/);
    assert.throws(() => validateBackupPreferences({ "vitrine-studio-v1": raw }), /vitrine-studio-v1/);
  }
});
