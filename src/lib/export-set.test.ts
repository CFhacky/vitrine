import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import assert from "node:assert/strict";
import test from "node:test";
import { exportMessage } from "./export-issue.ts";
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


test("export guidance keeps authored recovery steps and omits private exception details", async () => {
  const privatePath = "private-fixture/documents/full.zip";
  assert.equal(exportMessage(new Error(privatePath), "Try again."), "Try again.");
  assert.match(exportMessage(new DOMException(privatePath, "NotAllowedError"), ""), /^Access denied/);
  assert.match(exportMessage(new DOMException(privatePath, "QuotaExceededError"), ""), /^Not enough space/);
  await assert.rejects(zipStored([{ name: "large", blob: { size: 4294967295 } as Blob }]), error => {
    assert.match(exportMessage(error, ""), /ZIP limits.*smaller batches/);
    return true;
  });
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

test("bounded CRC reads preserve payloads and mark UTF-8 ZIP names as Unix files", async () => {
  const unit = 1024 * 1024;
  const bytes = new Uint8Array(2 * unit + 17);
  for (let i = 0; i < bytes.length; i++) bytes[i] = ((i * 13) ^ (i >>> 12)) & 255;
  const reads: number[] = [];
  const stop = new AbortController();
  let cancelling = false;
  class Probe extends Blob {
    override slice(start?: number, end?: number, type?: string) {
      return new Probe([super.slice(start, end, type)], { type });
    }
    override async arrayBuffer() {
      reads.push(this.size);
      const data = await super.arrayBuffer();
      if (cancelling) stop.abort();
      return data;
    }
  }
  const files = [
    { name: "A/一.pdf", blob: new Probe([bytes], { type: "application/pdf" }) },
    { name: "empty", blob: new Blob([]) },
  ];
  const archive = await zipStored(files);
  assert.deepEqual(reads, [unit, unit, 17]);
  const zip = Buffer.from(await archive.arrayBuffer());
  assert.equal(zip.readUInt32LE(14), crc32(bytes));
  // Info-ZIP recodes DOS names as OEM bytes even if the UTF-8 flag is set.
  // Verify both creator and readable, non-executable file permissions, then
  // normalize just those fields for the byte-for-byte historical comparison.
  let central = zip.readUInt32LE(zip.length - 6);
  for (const file of files) {
    assert.equal(zip.readUInt32LE(central), 0x02014b50);
    assert.equal(zip.readUInt16LE(central + 4), 0x0314);
    assert.equal(zip.readUInt16LE(central + 8), 0x800);
    assert.equal(zip.readUInt32LE(central + 38), 0o100644 * 65536);
    zip[central + 5] = 0;
    zip.writeUInt32LE(0, central + 38);
    central += 46 + Buffer.byteLength(file.name);
  }
  // Captured from the original whole-file implementation, including its
  // UTF-8 filename, empty entry, central directory and zero timestamps.
  assert.equal(createHash("sha256").update(zip).digest("hex"),
    "bbfe89055bd0134df5d807694b3ec0fb1d9c9ef4738b091faea303be2e610d39");
  reads.length = 0;
  cancelling = true;
  await assert.rejects(zipStored(files, stop.signal, () => assert.fail()), { name: "AbortError" });
  assert.deepEqual(reads, [unit]);
});

test("classic ZIP refuses a short read before reporting the entry complete", async () => {
  class ShortRead extends Blob {
    override async arrayBuffer() {
      return new ArrayBuffer(0);
    }
  }
  await assert.rejects(
    zipStored([{ name: "part.pdf", blob: new ShortRead(["missing"]) }], undefined, () => assert.fail()),
    /Incomplete file read/,
  );
});
