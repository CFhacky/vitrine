import { strict as assert } from "node:assert";
import test from "node:test";
import type { Chapter, Series } from "./library.ts";
import { addChapters, moveChapter, newVolume, readVolumes, resolveVolume } from "./studio.ts";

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
