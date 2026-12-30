import assert from "node:assert/strict";
import test from "node:test";
import { encodeBackup, decodeBackup, type CabinetCopy } from "./backup.ts";

const source = {
 shelves:[{ id:"unsorted",name:"Unsorted",createdAt:0 }],
 pages:[{id:"j",title:"Joined",tags:[],shelfId:"unsorted",blob:new Blob(["joined"]),
 originals:[{id:"old",blob:new Blob(["original"])}]}],
 journal:{jobs:[],quarantine:[{id:"held",input:{blob:new Blob(["review"])}}]},
 preferences:{"vitrine-theme":"midnight"}
} as unknown as CabinetCopy;

test("roundtrip includes originals, quarantine, and preferences", async () => {
 const copy=await decodeBackup(await encodeBackup(source));
 assert.equal(await copy.pages[0].blob.text(),"joined");
 assert.equal(await copy.pages[0].originals?.[0].blob.text(),"original");
 assert.equal(await copy.journal.quarantine[0].input.blob.text(),"review");
 assert.deepEqual(copy.preferences,source.preferences);
});
test("reject corrupt index, corrupt payload, truncation and trailing data",async()=>{
 const f=await encodeBackup(source);
 for (const damage of [new Blob([f.slice(0,70),"!",f.slice(71)]),new Blob([f.slice(0,-1),"!"]),f.slice(0,-1),new Blob([f,"!"])])
 await assert.rejects(decodeBackup(damage), /Invalid/);
});
