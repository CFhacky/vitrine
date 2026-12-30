import { strict as assert } from "node:assert";
import test from "node:test";
import { auditCabinet, pagePlacements } from "./cabinet-audit.ts";
import type { Piece } from "./cabinet-store.ts";

const source = "https://example.org/book/chapter-12";
function page(id: string, imageUrl = id, sourcePage = source): Piece {
  return { id, shelfId:"s", title:id, imageUrl, sourcePage, artist:"", notes:"", tags:[],
    host:"example.org", savedAt:1, width:1, height:1, mime:"image/png", bytes:1, order:1 };
}
const stored = (id: string) => ({ ...page(id), blob:new Blob(["x"]) });
function cabinet(): Parameters<typeof auditCabinet>[0] {
  return {
    shelves:[{ id:"s", name:"Cedar", createdAt:1 }],
    pages:[{ ...page("joined","1"), originals:[stored("1"),stored("2")] }],
    jobs:[{ url:source + "/#reader", label:"Chapter 12", shelfId:"s", state:"complete",
      expected:["1","2","3"], missing:[], reason:"" }],
    held:[{ id:"held", rowKey:"row", reason:"review", input:stored("3") }],
    bookmarks:["joined"],
  };
}

test("audit includes held and stitched pages exactly once, without changing state",()=>{
  const data=cabinet();
  const before=structuredClone(data);
  assert.deepEqual(auditCabinet(data),[]);
  assert.deepEqual(data,before);
});

test("complete status cannot mask missing pages or borrow from other chapters or shelves",()=>{
  const data=cabinet();
  data.held=[];
  data.pages.push(page("other","3",source+"b"),{...page("other book","3"),shelfId:"t"});
  data.shelves.push({id:"t", name:"Pine", createdAt:3});
  const report=auditCabinet(data);
  assert.equal(report.length,1);
  assert.equal(report[0].severity,"error");
  assert.match(report[0].detail,/1 of 3 missing .*3/);
});

test("repeated placement, stale bookmark and orphan shelf are separate findings",()=>{
  const data=cabinet();
  data.pages.push(page("copy","2",source+"/"), page("local1","",""),page("local2","",""),
    {...page("orphan"),shelfId:"gone"});
  data.bookmarks.push("missing");
  const report=auditCabinet(data);
  assert.equal(report.length,3);
  assert.ok(report.some(row=>row.severity==="error" && row.detail.includes("missing shelf")));
  assert.ok(report.some(row=>row.detail.includes("repeats")));
  assert.ok(report.some(row=>row.detail.includes("Bookmark")));
});

test("unknown inventories and stale outstanding records produce warnings",()=>{
  const data=cabinet();
  data.jobs[0].state="pending";
  data.jobs.push({...data.jobs[0],expected:[],label:"Chapter 13"});
  assert.deepEqual(auditCabinet(data).map(row=>row.severity),["warning","warning"]);
});

test("repair targets the original remote job only for an actual inventory gap", () => {
  const data = cabinet();
  data.jobs[0].url = source + "/#reader";
  data.held = [];
  data.bookmarks.push("stale");
  const repairs = auditCabinet(data).filter(r => r.repairUrl);
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].repairUrl, data.jobs[0].url);
  assert.ok(!repairs[0].detail.includes(source));
  assert.equal(data.jobs[0].state, "complete");
  data.pages.push(page("recovered", "3"));
  assert.ok(auditCabinet(data).every(r => !r.repairUrl));
});

test("local, orphaned, unverified and stale records never offer remote repairs", () => {
  const data = cabinet();
  const job = data.jobs[0];
  data.jobs = [
    {...job, url:"file:///archive/book"},
    {...job, url:"not-a-url"},
    {...job, url:"https://person:secret@example.org/book"},
    {...job, shelfId:"unknown"},
    {...job, expected:[]},
    {...job, state:"incomplete", missing:["3"]},
  ];
  const issues = auditCabinet(data);
  assert.ok(issues.length >= 6);
  assert.ok(issues.every(r => !r.repairUrl));
});

test("repair uses each nested original's shelf and follows held pages through joins", () => {
  const data = cabinet();
  data.shelves.push({ id: "t", name: "Other", createdAt: 3 });
  const other = { ...stored("3"), shelfId: "t" };
  data.pages[0].originals = [
    other,
    { ...stored("inner"), imageUrl: "", originals: [stored("2")] },
  ];
  data.held[0].input = { ...stored("held"), imageUrl: "", shelfId: "t", originals: [stored("4")] };
  data.jobs[0].expected.push("4");
  const urls = [...data.pages, data.held[0].input]
    .flatMap((root) => [...pagePlacements(root)])
    .filter((row) => row.shelfId === "s" && row.imageUrl)
    .map((row) => row.imageUrl)
    .sort();
  assert.deepEqual(urls, ["1", "2", "4"]);
  const report = auditCabinet(data);
  assert.equal(report.length, 1);
  assert.match(report[0].detail, /1 of 4 missing .*3/);
  assert.equal(report[0].repairUrl, data.jobs[0].url);
});
