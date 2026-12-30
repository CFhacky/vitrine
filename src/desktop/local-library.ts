// Desktop evaluation only. The web app must never expose this through a route.
// The host supplies the storage directory and the approved source root.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { open, link, unlink, mkdir, lstat, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import { imageDimensions, sniffImageMime } from "../lib/image-probe.ts";

type Mode = "copy" | "reference";
type Entry = {
  name: string;
  digest: string;
  mode: Mode;
  bytes: number;
  width: number;
  height: number;
};
const maxImage = 32 * 1024 * 1024;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function readRegular(root: string, name: string, signal?: AbortSignal) {
  if (
    !name ||
    isAbsolute(name) ||
    name.split("/").some((p) => !p || p === ".." || p === "." || /[\\:\0]/.test(p))
  )
    throw Error("Invalid relative filename.");
  const file = join(root, name);
  if (!inside(root, file) || (await realpath(file)) !== file)
    throw Error("Linked files are unsupported.");
  const info = await lstat(file);
  if (!info.isFile() || info.size < 1 || info.size > maxImage)
    throw Error("Expected a regular image up to 32 MiB.");
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(info.size);
    let n = 0;
    while (n < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, n, Math.min(256 * 1024, bytes.length - n), n);
      if (!bytesRead) throw Error("File changed while reading.");
      n += bytesRead;
    }
    const after = await handle.stat();
    if (
      info.dev !== after.dev ||
      info.ino !== after.ino ||
      info.size !== after.size ||
      info.mtimeMs !== after.mtimeMs
    )
      throw Error("File changed while reading.");
    return bytes;
  } finally {
    await handle.close();
  }
}

async function persist(root: string, digest: string, bytes: Uint8Array, signal?: AbortSignal) {
  const path = join(root, digest);
  const temp = join(root, ".incoming-" + randomUUID());
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes, { signal });
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    // A same-volume hard link publishes complete bytes without replacing
    // an existing object, including one written by a second process.
    try {
      await link(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (sha(await readRegular(root, digest, signal)) !== digest)
      throw Error("Stored object checksum mismatch.");
  } finally {
    await unlink(temp);
  }
}

// One catalog per source tree. History remains queryable even if a later
// version appears at the same relative path. No automatic object deletion.
export async function openLocalLibrary(directory: string, source: string) {
  const root = await realpath(directory);
  const input = await realpath(source);
  if (inside(root, input) || inside(input, root))
    throw Error("Use separate storage and input trees.");
  const objects = join(root, "objects");
  await mkdir(objects, { recursive: true, mode: 0o700 });
  if ((await realpath(objects)) !== objects) throw Error("Linked object directory.");
  const db = new DatabaseSync(join(root, "catalog.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== 0 && version !== 1) throw Error("Unsupported desktop catalog version.");
    if (version === 0)
      db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS history (
        revision INTEGER PRIMARY KEY,
        name TEXT NOT NULL, digest TEXT NOT NULL, mode TEXT NOT NULL,
        bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_path ON history(name, revision);
      PRAGMA user_version=1;
      COMMIT;
    `);
    const latest = db.prepare("SELECT * FROM history WHERE name=? ORDER BY revision DESC LIMIT 1");
    const add = db.prepare(
      "INSERT INTO history(name,digest,mode,bytes,width,height) VALUES (?,?,?,?,?,?)",
    );
    async function ingest(
      names: string[],
      mode: Mode,
      signal?: AbortSignal,
      progress?: (done: number) => void,
    ) {
      if (mode !== "copy" && mode !== "reference") throw Error("Unknown storage mode.");
      if (names.length > 4096 || new Set(names).size !== names.length)
        throw Error("Invalid batch.");
      const pending: Entry[] = [];
      for (const name of names) {
        signal?.throwIfAborted();
        const bytes = await readRegular(input, name, signal);
        const dimensions = imageDimensions(bytes);
        if (
          !sniffImageMime(bytes) ||
          !dimensions ||
          dimensions.width <= 0 ||
          dimensions.height <= 0 ||
          dimensions.width * dimensions.height > 48_000_000
        )
          throw Error("Unsupported or oversized image.");
        const digest = sha(bytes);
        if (mode === "copy") await persist(objects, digest, bytes, signal);
        pending.push({ name, digest, mode, bytes: bytes.length, ...dimensions });
        progress?.(pending.length);
      }
      signal?.throwIfAborted();
      db.exec("BEGIN IMMEDIATE");
      try {
        let saved = 0;
        for (const item of pending) {
          const prior = latest.get(item.name);
          if (prior?.digest === item.digest && prior.mode === mode) continue;
          add.run(item.name, item.digest, mode, item.bytes, item.width, item.height);
          saved++;
        }
        db.exec("COMMIT");
        return saved;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    function list() {
      return db
        .prepare(
          "SELECT * FROM history WHERE revision IN (SELECT MAX(revision) FROM history GROUP BY name) ORDER BY name",
        )
        .all();
    }
    async function read(revision: number) {
      const row = db.prepare("SELECT * FROM history WHERE revision=?").get(revision);
      if (!row || typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest))
        throw Error("Unknown image.");
      const bytes =
        row.mode === "copy"
          ? await readRegular(objects, row.digest)
          : await readRegular(input, String(row.name));
      if (sha(bytes) !== row.digest)
        throw Error("Image changed or damaged. Original catalog entry retained.");
      return bytes;
    }
    return { ingest, list, read, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
