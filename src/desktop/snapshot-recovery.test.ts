import assert from "node:assert/strict";
import fs, {
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { openLocalLibrary } from "./local-library.ts";

// A valid uncompressed RGB page spanning several native 256 KiB reads.
function page(color: number) {
  function chunk(type: string, data: Buffer) {
    const block = Buffer.alloc(12 + data.length);
    block.writeUInt32BE(data.length);
    block.write(type, 4);
    data.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(512, 0);
  header.writeUInt32BE(512, 4);
  header[8] = 8;
  header[9] = 2;
  const row = 1 + 512 * 3;
  const pixels = Buffer.alloc(row * 512, color);
  for (let i = 0; i < pixels.length; i += row) pixels[i] = 0;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("Recover a multi-chunk snapshot and resume an aborted import without publishing partial work", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "vitrine-recovery-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(base, "input"),
    root = join(base, "original"),
    dest = join(base, "backups");
  for (const path of [input, root, dest]) await mkdir(path);
  const first = page(52),
    second = page(197);
  await writeFile(join(input, "1.png"), first);
  await writeFile(join(input, "2.png"), second);
  const writer = await openLocalLibrary(root, input);
  let directory: string;
  try {
    await writer.ingest(["1.png"], "copy");
    const job = await writer.queueCopy(["2.png"]);
    const stop = new AbortController();
    await assert.rejects(
      writer.resumeCopy(job, stop.signal, () => stop.abort()),
      { name: "AbortError" },
    );
    assert.ok(writer.hasPendingCopy(job));
    assert.equal(writer.list().length, 1);
    // An aborted import can leave a complete, uncommitted object behind.
    assert.equal((await readdir(join(root, "objects"))).length, 2);

    const managed = join(root, "objects", String(writer.list()[0].digest));
    const original = await stat(managed);
    const probe = await open(managed, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const read = prototype.read;
    const interrupt = new AbortController();
    const handles: FileHandle[] = [];
    const hook = t.mock.method(
      prototype,
      "read",
      async function (this: FileHandle, ...args: unknown[]) {
        const result = await Reflect.apply(read, this, args);
        // Interrupt verification of the destination, after the source was read.
        const info = await this.stat();
        if (info.ino !== original.ino || info.dev !== original.dev) {
          assert.ok(result.bytesRead > 0 && result.bytesRead < first.length);
          handles.push(this);
          interrupt.abort();
        }
        return result;
      },
    );
    await assert.rejects(writer.snapshot(dest, { signal: interrupt.signal }), {
      name: "AbortError",
    });
    hook.mock.restore();
    assert.equal(handles.length, 1);
    assert.equal(handles[0].fd, -1);
    const [partial] = await readdir(dest);
    assert.ok(!(await readdir(join(dest, partial))).includes("catalog.sqlite"));
    await assert.rejects(openLocalLibrary(join(dest, partial)), /unavailable/);

    const saved = await writer.snapshot(dest);
    directory = saved.directory;
    assert.notEqual(directory, join(dest, partial));
    assert.equal(saved.bytes, first.length);
    assert.equal(saved.queued, 1);
    assert.equal((await readdir(join(directory, "objects"))).length, 1);
    const restored = await openLocalLibrary(directory, input, "resume");
    try {
      assert.equal(await restored.resumeCopy(job), 1);
      assert.deepEqual(restored.pendingCopies(), []);
      assert.ok(writer.hasPendingCopy(job));
      assert.equal(writer.list().length, 1);
    } finally {
      restored.close();
    }
  } finally {
    writer.close();
  }
  await rm(root, { recursive: true });
  await rm(input, { recursive: true });
  const offline = await openLocalLibrary(directory);
  try {
    assert.deepEqual(await offline.read(1), first);
    assert.deepEqual(await offline.read(2), second);
  } finally {
    offline.close();
  }
});

test("Snapshot cleanup preserves a replacement made while the catalog link completes", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "vitrine-publish-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(base, "input"),
    root = join(base, "root"),
    dest = join(base, "backups");
  for (const path of [source, root, dest]) await mkdir(path);
  const writer = await openLocalLibrary(root, source);
  const link = fs.link;
  let replacePublished = false;
  let foreign = "";
  // Inject the race after the hard link succeeds but before the caller resumes.
  const hook = t.mock.method(fs, "link", async (from: string, to: string) => {
    await link(from, to);
    foreign = replacePublished ? to : from;
    await fs.rename(foreign, foreign + ".moved");
    await writeFile(foreign, "other writer", { flag: "wx" });
  });
  syncBuiltinESMExports();
  try {
    const { directory } = await writer.snapshot(dest);
    assert.equal(await fs.readFile(foreign, "utf8"), "other writer");
    const restored = await openLocalLibrary(directory);
    try {
      assert.deepEqual(restored.list(), []);
    } finally {
      restored.close();
    }
    replacePublished = true;
    await assert.rejects(writer.snapshot(dest), /Published catalog changed/);
    assert.equal(await fs.readFile(foreign, "utf8"), "other writer");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    writer.close();
  }
});
