import { strict as assert } from "node:assert";
import test from "node:test";
import type { Chapter, Series } from "./library.ts";
import { rotatePage, type Rotation } from "./page-rotation.ts";
import { addChapters, moveChapter, movePage, newVolume, readVolumes, resolveVolume, relinkVolumeChapter, setPageOrder } from "./studio.ts";

const chapter = (key: string, count: number) => ({
  key, label: "Chapter " + key, shelfId:"s", pieces: Array.from({length:count}, (_,i) => ({
    id: key === "12" ? String.fromCharCode(97+i) : key+"-"+i,
  })),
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

test("rotations bind to page IDs, survive reordering, and reset after four turns", () => {
  const source = placed(["a", "b", "c"]);
  Object.assign(source.pieces[0], { width: 720, height: 960 });
  const turns = rotatePage(new Map(), "a", -90);
  const updated = setPageOrder(draft, source, ["c", "a", "b"], turns);
  const [saved] = readVolumes(JSON.stringify([{ ...updated, id: "saved" }]));
  const resolved = resolveVolume(saved, withPages(source)).chapters[0];
  assert.equal(resolved.rotations?.get("a"), 270);
  assert.equal(resolved.pieces[1].width, 960);
  assert.equal(resolved.pieces[1].height, 720);
  assert.equal(source.pieces[0].width, 720);
  let reset = turns;
  for (let i = 0; i < 3; i++) reset = rotatePage(reset, "a", -90);
  assert.equal(turns.get("a"), 270);
  assert.equal(reset.size, 0);
  assert.deepEqual(setPageOrder(updated, source, ["a", "b", "c"], reset), draft);
});

test("Studio rejects orphaned, malformed and repeated rotation instructions", () => {
  const bad: unknown[] = [null, {}, [], [null], [["a",0]], [["x",90]], [["a","90"]], [["a",45]], [["a",180],["a",270]]];
  for (const rotations of bad) {
    const item = { ...custom.items[0], rotations };
    assert.throws(() => readVolumes(JSON.stringify([{ ...custom, items:[item], id:"v" }])));
  }
  assert.throws(() => setPageOrder(draft, original, ["a","b","c"], new Map<string, Rotation>([["unknown",90]])));
});

test("crop margins refer to original pixels before rotation and cannot drift on replacement", () => {
  const source = placed(["a","b","c"]);
  Object.assign(source.pieces[0], {width:900,height:1600});
  const crop = {width:900,height:1600,left:7,right:38,top:5,bottom:75};
  const current = setPageOrder(draft, source, ["a","b","c"], new Map([["a",90]]), new Map([["a",crop]]));
  const [saved] = readVolumes(JSON.stringify([{...current,id:"v"}]));
  const page = resolveVolume(saved,withPages(source)).chapters[0].pieces[0];
  assert.deepEqual([page.width,page.height], [1520,855]);
  assert.deepEqual([source.pieces[0].width,source.pieces[0].height], [900,1600]);
  assert.deepEqual(setPageOrder(saved, source, ["a","b","c"]).items, draft.items);
  source.pieces[0].width = 850;
  const result = resolveVolume(saved, withPages(source));
  assert.equal(result.conflicts, 1);
  assert.deepEqual(result.chapters, []);
});

test("invalid crop boxes fail validation before a backup can be restored", () => {
  const crop = {width:900,height:1600,left:7,right:38,top:5,bottom:75};
  for (const invalid of [null, {}, {...crop,left:-1}, {...crop,top:0.5}, {...crop,bottom:1595},
    {...crop,right:893}, {...crop,height:"1600"}, {...crop,extra:"field"}]) {
    const item = { ...custom.items[0], crops:[["a",invalid]] };
    assert.throws(() => readVolumes(JSON.stringify([{ ...custom, items:[item], id:"v" }])));
  }
});

test("legacy Studio references upgrade without writes and follow IDs across key changes", () => {
  const legacy = {...custom,items:custom.items.map(({key,label,pageOrder})=>({key,label,pageOrder}))};
  const before = structuredClone(legacy);
  const {updated, changes} = resolveVolume(legacy,withPages(original));
  assert.deepEqual(legacy,before);
  assert.equal(changes,3);
  assert.equal(updated.items[0].anchor,"a");
  const renamed = {...original,key:"new chapter",label:"Chapter XII"};
  const matched = resolveVolume(updated,withPages(renamed));
  assert.equal(matched.changes,1);
  assert.equal(matched.updated.items[0].key,"new chapter");
  assert.deepEqual(matched.chapters[0].pieces.map(p=>p.id),["c","a","b"]);
  assert.equal(resolveVolume(legacy,withPages(renamed)).missing,1);
  const missing = resolveVolume(updated,withPages(placed(["x","b","c"])));
  assert.equal(missing.missing,1);
  assert.deepEqual(missing.chapters,[]);
});

test("explicit relinking preserves custom edits and rejects a conflicting placement",()=>{
  const placedAgain = placed(["x","b","c"]);
  const changed = relinkVolumeChapter(custom,0,placedAgain);
  assert.deepEqual(changed.items[0].pageOrder,custom.items[0].pageOrder);
  assert.equal(resolveVolume(changed,withPages(placedAgain)).conflicts,1);
  assert.deepEqual(resolveVolume(changed,withPages(placedAgain)).chapters,[]);
  assert.throws(()=>relinkVolumeChapter(custom,0,series.chapters[1]));
  assert.throws(()=>relinkVolumeChapter(custom,0,{...original,shelfId:"other"}));
  assert.throws(()=>readVolumes(JSON.stringify([{...custom,id:"saved",items:[{...custom.items[0],referenceVersion:3}]}])));
});

test("spread positions use edited dimensions, preserve originals and shift following chapters", async () => {
  const { outputPages } = await import("./volume-spreads.ts");
  const source = placed(["a","b","c"]);
  Object.assign(source.pieces[0], {width:900,height:1600});
  Object.assign(source.pieces[1], {width:1000,height:1500});
  const crop = {width:900,height:1600,left:7,right:38,top:5,bottom:75};
  const joined = setPageOrder(draft, source, ["a","b","c"], new Map([["a",90]]), new Map([["a",crop]]), [["a","b","ltr"]]);
  const [saved] = readVolumes(JSON.stringify([{...joined,id:"v"}]));
  const result = resolveVolume(saved,withPages(source));
  assert.equal(result.pages,6);
  assert.deepEqual(result.rows.map(row => row.page), [1,3,6]);
  const output = outputPages(result.chapters[0]);
  assert.deepEqual(output.map(piece=>piece.id),["a","c"]);
  assert.deepEqual([output[0].width,output[0].height],[2520,1500]);
  assert.deepEqual([source.pieces[0].width,source.pieces[0].height], [900,1600]);
  assert.deepEqual(setPageOrder(saved, source, ["a","b","c"]).items, draft.items);
});

test("spread pairs must be adjacent, directed and disjoint before restore or save", async () => {
  const { validateBackupPreferences } = await import("./backup-preferences.ts");
  for (const spreads of [null, {}, [], [null], [["c","a"]], [["c","a","unknown"]], [["c","b","rtl"]],
    [["a","c","ltr"]], [["x","c","rtl"]], [["c","a","rtl"],["a","b","ltr"]]]) {
    const item = { ...custom.items[0], spreads };
    const raw = JSON.stringify([{ ...custom, items:[item], id:"v" }]);
    assert.throws(() => readVolumes(raw));
    assert.throws(() => validateBackupPreferences({ "vitrine-studio-v1": raw }));
  }
  assert.throws(() => setPageOrder(custom, original, ["a","b","c"], undefined, undefined, [["a","c","rtl"]]));
});

test("insert and replacement retain original anchors, survive restore and block missing donors", async () => {
  const { placementLibrary } = await import("./volume-placements.ts");
  const donor = chapter("14", 2);
  const library = placementLibrary([donor],series.shelfId);
  const candidate = setPageOrder(draft,original,["14-0","14-1","b","c"],undefined,undefined,undefined,
    [["14-0","a"],["14-1",null]],library);
  const [saved] = readVolumes(JSON.stringify([{...candidate,id:"v"}]));
  assert.equal(saved.items[0].anchor, "a");
  const complete = { ...series, chapters:[...withPages(original).chapters,donor] };
  const result = resolveVolume(saved,complete);
  assert.deepEqual(result.chapters[0].pieces.map(piece => piece.id),["14-0","14-1","b","c"]);
  assert.deepEqual(result.rows.map(row => row.page),[1,5,8]);
  assert.deepEqual(addChapters(saved,[donor]),saved);
  assert.deepEqual(setPageOrder(saved,original,["a","b","c"]).items,draft.items);
  assert.deepEqual(original.pieces.map(piece=>piece.id),["a","b","c"]);
  assert.deepEqual(donor.pieces.map(piece=>piece.id),["14-0","14-1"]);
  for (const altered of [[], [{...donor,shelfId:"other"}], [donor,donor], [chapter("14",1)]]) {
    const missing = resolveVolume(saved,{...series,chapters:[...withPages(original).chapters,...altered]});
    assert.equal(missing.conflicts,1);
    assert.deepEqual(missing.chapters,[]);
  }
  const newSource = {...complete,chapters:[placed(["a","b","c","x"]), ...complete.chapters.slice(1)]};
  assert.deepEqual(resolveVolume(saved,newSource).chapters,[]);
});

test("placement targets and borrowed IDs must be unique, disjoint and known", async () => {
  const { validateBackupPreferences } = await import("./backup-preferences.ts");
  for (const placements of [null, {}, [], [null], [["c"]], [["c","a"]], [["c",""]], [["c",0]],
    [["c","x"],["a","x"]], [["a",null],["a","x"]], [["x",null]], [["a",null],["b",null],["c",null]]]) {
    const item = { ...custom.items[0], placements };
    const raw = JSON.stringify([{ ...custom, id:"v", items:[item] }]);
    assert.throws(() => readVolumes(raw));
    assert.throws(() => validateBackupPreferences({ "vitrine-studio-v1": raw }));
  }
  assert.throws(() => setPageOrder(custom,original,["a","b","x"],undefined,undefined,undefined,[["x","c"]]));
});
