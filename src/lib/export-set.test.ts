import assert from "node:assert/strict";
import test from "node:test";
import { cbzDownloadName, cbzStored, pictureFileName, writeDirectory, zipStored } from "./export-set.ts";

test("file names stay unique and in scan position", () => {
  const used = new Set<string>();
  const first = pictureFileName("Chapter 1 / plate", 0, "image/webp", used);
  const second = pictureFileName("Chapter 1 / plate", 1, "image/jpeg", used);
  assert.equal(first, "001-Chapter-1-plate.webp");
  assert.equal(second, "002-Chapter-1-plate.jpg");
});

test("a stored zip starts with a local file header and names the picture", async () => {
  const blob = await zipStored([{ name: "001-plate.webp", blob: new Blob(["picture"]) }]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.ok(new TextDecoder().decode(bytes).includes("001-plate.webp"));
});

test("cbz exports a valid stored archive with comicbook mime type", async () => {
  assert.equal(cbzDownloadName("Chapter 127"), "Chapter-127.cbz");
  const blob = await cbzStored([{ name: "Chapter-127/001.jpg", blob: new Blob(["page"]) }]);
  assert.equal(blob.type, "application/vnd.comicbook+zip");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
});


test("oversized archives stop before reading any image", async () => {
  const file = { name: "test", blob: { size: 4294967295 } as Blob };
  await assert.rejects(zipStored([file]), /ZIP limits/);
  await assert.rejects(zipStored(Array(65535).fill({ name: "a", blob: new Blob() })), /ZIP limits/);
});

test("lazy CBZ packaging and directory writes do not request another file after cancellation",async()=>{
  for(const mode of ["folder","cbz"]){
    const log:string[]=[];
    const controller=new AbortController();
    const plan={
      length:3,
      async *produce() {
        for(const name of ["a","b","c"]){
          log.push(name);
          yield {name,blob:new Blob([name])};
        }
      },
    };
    const directory={
      async getFileHandle() {
        return {async createWritable(){
          return {
            async write(){log.push("write");},
            async close(){log.push("close");},
          };
        }};
      },
    };
    const stop=()=>controller.abort();
    await assert.rejects(mode==="folder"?
      writeDirectory(directory,plan,stop,controller.signal):
      cbzStored(plan,controller.signal,stop),{name:"AbortError"});
    assert.deepEqual(log,mode==="folder"?["a","write","close"]:["a"]);
  }
});

test("an in-progress folder file aborts on disk failure without reporting completion",async()=>{
  let aborted=0;
  const directory={
    async getFileHandle() {
      return {async createWritable(){
        return {
          async write(){throw Error("Disk full");},
          async abort(){aborted++;},
          async close(){assert.fail();},
        };
      }};
    },
  };
  const files=Array.from({length:12},(_,i)=>({name:String(i),blob:new Blob(["file"])}));
  await assert.rejects(writeDirectory(directory,files,()=>assert.fail()),/Disk full/);
  assert.equal(aborted,4);
});
