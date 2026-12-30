// Desktop evaluation only. The web app must never expose this through a route.
// The host supplies the storage directory and the approved source root.
import { backup, DatabaseSync } from "node:sqlite";
import {
  constants,
  createReadStream,
  lstatSync,
  realpathSync,
  unlinkSync,
  type Stats,
  type BigIntStats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  open,
  opendir,
  link,
  mkdtemp,
  mkdir,
  lstat,
  realpath,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspectObjects } from "./object-inventory.ts";
import { ignoreObserverRejection } from "./observer.ts";
import { SourceUnavailable, storageFailure, throwSourceUnavailable } from "./storage-failure.ts";
import { imageDimensions, sniffImageMime } from "../lib/image-probe.ts";

export class WatchQueueBusy extends Error {
  readonly pendingJobs: number;
  readonly pendingPages: number;

  constructor(pendingJobs: number, pendingPages: number) {
    super("Finish pending copies before watching.");
    this.pendingJobs = pendingJobs;
    this.pendingPages = pendingPages;
  }
}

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

function sourceFingerprint(path: string, info: BigIntStats) {
  return sha(Buffer.from(JSON.stringify([path, String(info.dev), String(info.ino)])));
}

// Never add a child to another catalog's objects folder. Even a valid new
// snapshot there would invalidate the preserved copy's inventory. Check the
// resolved ancestors rather than relying on a generated snapshot name.
export function checkCatalogDestination(base: string, binding?: string) {
  for (let path = base; ; path = dirname(path)) {
    // Disconnected v2 readers know only the fingerprint of the source.
    if (binding && sourceFingerprint(path, lstatSync(path, { bigint: true })) === binding)
      throw Error("Select a backup location outside the library and source.");
    if (
      lstatSync(join(path, "objects"), { throwIfNoEntry: false })?.isDirectory() &&
      (lstatSync(join(path, "catalog.sqlite"), { throwIfNoEntry: false }) ||
        lstatSync(join(path, ".pending.sqlite"), { throwIfNoEntry: false }))
    )
      throw Error("Select a location outside existing catalogs and snapshots.");
    if (dirname(path) === path) return;
  }
}

type Identity = Pick<Stats, "dev" | "ino"> | Pick<BigIntStats, "dev" | "ino">;
function sameIdentity(before: Identity, after: Identity) {
  return before.dev === after.dev && before.ino === after.ino;
}

// Another valid catalog can be bound to the very same source. Send
// stable identifiers through structured clone, without job or page names.
function identity({ dev, ino }: BigIntStats) {
  return { dev, ino };
}
export type CatalogPin = ReturnType<typeof pinCatalog>;
export function pinCatalog(directory: string) {
  const root = realpathSync.native(directory);
  const folder = lstatSync(root, { bigint: true });
  const file = lstatSync(join(root, "catalog.sqlite"), { bigint: true, throwIfNoEntry: false });
  if (!file) throw Error("Missing desktop catalog. Reconnect before resuming.");
  if (!folder.isDirectory() || !file.isFile()) throw Error("Linked or invalid catalog file.");
  const objects = lstatSync(join(root, "objects"), { bigint: true });
  if (!objects.isDirectory()) throw Error("Linked or invalid object directory.");
  return { root, folder: identity(folder), file: identity(file), objects: identity(objects) };
}
export function checkCatalogPin(directory: string, expected: CatalogPin) {
  const now = pinCatalog(directory);
  if (now.root !== expected.root || !sameIdentity(now.folder, expected.folder) ||
      !sameIdentity(now.file, expected.file) || !sameIdentity(now.objects, expected.objects))
    throw Error("Catalog changed. Reconnect the original and check pending copies.");
}

function sameInventory(before: BigIntStats, after: BigIntStats) {
  return (
    sameIdentity(before, after) &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}
function sameFile(before: Stats, after: Stats) {
  return (
    sameIdentity(before, after) &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

function requireImage(bytes: Uint8Array) {
  const dimensions = imageDimensions(bytes);
  if (
    !sniffImageMime(bytes) ||
    !dimensions ||
    dimensions.width <= 0 ||
    dimensions.height <= 0 ||
    dimensions.width * dimensions.height > 48_000_000
  )
    throw Error("Unsupported or oversized image.");
  return dimensions;
}

// A second failure while closing a handle must not hide a volume failure
// and let the worker or watcher attempt every remaining page.
async function withFileCleanup<T>(run: () => Promise<T>, cleanup: () => Promise<void>) {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      if (!storageFailure(error)) throw cleanupError;
    }
    throw error;
  }
  await cleanup();
  return result;
}

function relativeFilename(name: unknown): name is string {
  // Check segments without allocating a string for every separator.
  return (
    typeof name === "string" && !isAbsolute(name) && !/[\\:\0]|(?:^|\/)\.{0,2}(?:\/|$)/.test(name)
  );
}

// Native pickers use platform separators. Catalogs, transfers and
// queued work always use forward slashes, preserving exact Unicode names.
export function selectionPaths(names: string[], separator = sep) {
  if (names.length > 4096) throw Error("Invalid batch.");
  const paths = Array.from(names, (name) => {
    if (typeof name !== "string" || /[\uD800-\uDFFF]/u.test(name))
      throw Error("Invalid relative filename.");
    const path = separator === "\\" ? name.replaceAll("\\", "/") : name;
    if (!relativeFilename(path)) throw Error("Invalid relative filename.");
    return path;
  });
  if (new Set(paths).size !== paths.length) throw Error("Invalid batch.");
  return paths;
}

async function regularInfo(root: string, name: string) {
  if (!relativeFilename(name)) throw Error("Invalid relative filename.");
  const file = join(root, name);
  if (!inside(root, file) || (await realpath(file)) !== file)
    throw Error("Linked files are unsupported.");
  const info = await lstat(file);
  if (!info.isFile() || info.size < 1 || info.size > maxImage)
    throw Error("Expected a regular image up to 32 MiB.");
  return { file, info };
}

// Pin every page before copying the first one. A missing later path should
// leave no objects, and a replacement during the scan must require a retry.
async function prepareSelection(root: string, names: string[], signal?: AbortSignal) {
  const scanned = new Map<string, Stats>();
  if (names.length > 1) {
    for (const name of names) {
      signal?.throwIfAborted();
      scanned.set(name, (await regularInfo(root, name)).info);
    }
  }
  async function read(name: string) {
    const { bytes, info } = await readRegular(root, name, signal, scanned.get(name));
    scanned.set(name, info);
    return bytes;
  }
  return { scanned, read };
}

async function withRegular<T>(
  root: string,
  name: string,
  consume: (handle: FileHandle, info: Stats) => Promise<T>,
) {
  const { file, info } = await regularInfo(root, name);
  const handle = await open(file, "r");
  return withFileCleanup(
    async () => {
      const result = await consume(handle, info);
      if (!sameFile(info, await handle.stat())) throw Error("File changed while reading.");
      return result;
    },
    () => handle.close(),
  );
}

function readRegular(root: string, name: string, signal?: AbortSignal, prior?: Stats) {
  return withRegular(root, name, async (handle, info) => {
    if (prior && !sameFile(prior, info))
      throw Error("Source changed during import. Retry the batch.");
    const bytes = Buffer.alloc(info.size);
    let n = 0;
    while (n < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, n, Math.min(256 * 1024, bytes.length - n), n);
      if (!bytesRead) throw Error("File changed while reading.");
      n += bytesRead;
    }
    return { bytes, info };
  });
}

async function persist(
  root: string,
  digest: string,
  bytes: Uint8Array,
  checkObjectRoot: () => void,
  signal?: AbortSignal,
) {
  const path = join(root, digest);
  // Reconciliation can revisit every page. Verify an existing object without
  // staging another full copy. Missing objects can be rebuilt from the source.
  async function verifyObject() {
    const stored = await readRegular(root, digest, signal);
    if (sha(stored.bytes) !== digest) throw Error("Stored object checksum mismatch.");
    return stored.info;
  }
  try {
    return await verifyObject();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = join(root, ".incoming-" + randomUUID());
  checkObjectRoot();
  const handle = await open(temp, "wx", 0o600);
  let owned: BigIntStats | undefined;
  function checkStage() {
    checkObjectRoot();
    if (!owned || !sameIdentity(owned, lstatSync(temp, { bigint: true })))
      throw Error("Staging file changed. Reopen the catalog.");
  }
  async function closeStage() {
    try {
      checkStage();
      unlinkSync(temp);
    } finally {
      await handle.close();
    }
  }
  await withFileCleanup(async () => {
    // Keep the original inode open through cleanup. A replacement can appear
    // at the same path while writing, syncing or waiting for the link.
    owned = await handle.stat({ bigint: true });
    checkStage();
    await handle.writeFile(bytes, { signal });
    await handle.sync();
    signal?.throwIfAborted();
    checkStage();
    // A same-volume hard link publishes complete bytes without replacing
    // an existing object, including one written by a second process.
    try {
      await link(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }, closeStage);
  // Removing the staging link can change ctime. Capture metadata afterwards.
  return verifyObject();
}

// A synced staging file does not make its later link durable. Flush the
// object names, then the parent entry for the object directory, before
// SQLite can commit their revisions. Linux only; the Windows host still
// needs a platform-specific durability check.
async function syncDirectory(path: string) {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  await withFileCleanup(
    () => dir.sync(),
    () => dir.close(),
  );
}

function checkHistory(db: DatabaseSync) {
  const table = db
    .prepare(
      "SELECT strict FROM pragma_table_list WHERE schema='main' AND type='table' AND name='history'",
    )
    .get();
  const columns = db.prepare("PRAGMA table_xinfo(history)").all();
  // Repeated names are normal history. Repeated revision IDs make an
  // ordinal read ambiguous and must never be carried through migration.
  if (
    table?.strict !== 1 ||
    columns.length !== 7 ||
    columns.some(
      (column, i) =>
        column.name !== ["revision", "name", "digest", "mode", "bytes", "width", "height"][i] ||
        column.type !== (i === 0 || i >= 4 ? "INTEGER" : "TEXT") ||
        column.pk !== (i === 0 ? 1 : 0) ||
        column.hidden !== 0,
    )
  )
    throw Error("Unrecognized desktop catalog schema.");
}

// V1 and early V2 catalogs may have no queue. A view, missing key or
// case-folding key can conceal jobs or cancel two distinct IDs at once.
function hasCopyQueue(db: DatabaseSync) {
  const table = db
    .prepare(
      "SELECT type, strict, wr FROM pragma_table_list WHERE schema='main' AND name='copy_queue' COLLATE NOCASE",
    )
    .get();
  if (!table) return false;
  if (table.type !== "table" || table.strict !== 1 || table.wr !== 0)
    throw Error("Unrecognized desktop copy queue schema.");
  const columns = db.prepare("PRAGMA table_xinfo(copy_queue)").all();
  if (
    columns.length !== 4 ||
    columns.some(
      (column, i) =>
        column.name !== ["id", "name", "digest", "prior"][i] ||
        column.type !== (i === 3 ? "INTEGER" : "TEXT") ||
        column.pk !== (i < 2 ? i + 1 : 0) ||
        column.notnull !== (i === 3 ? 0 : 1) ||
        column.hidden !== 0,
    ) ||
    db
      .prepare(
        `SELECT 1 FROM pragma_index_list('copy_queue') i, pragma_index_xinfo(i.name) x
      WHERE i.origin='pk' AND x.key=1 AND x.coll!='BINARY'`,
      )
      .get()
  )
    throw Error("Unrecognized desktop copy queue schema.");
  return true;
}

// These are fixed SQL expressions. Check byte lengths before scanning or
// returning damaged TEXT. A native path of 32,767 UTF-16 units fits even
// at three UTF-8 bytes per unit. Historical queue keys need not be UUIDs.
const maxCatalogText = 128 * 1024;
function registerCatalogText(db: DatabaseSync) {
  const encoding = String(db.prepare("PRAGMA encoding").get()?.encoding);
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  db.function("vitrine_text", { deterministic: true, directOnly: true }, (bytes) => {
    if (!(bytes instanceof Uint8Array)) return null;
    try {
      const value = decoder.decode(bytes);
      return value.includes("\0") ? null : value;
    } catch {
      return null;
    }
  });
}
function checkedText(column: string, bytes = maxCatalogText) {
  return `CASE WHEN octet_length(${column}) BETWEEN 1 AND ${bytes}
    THEN vitrine_text(CAST(${column} AS BLOB)) END`;
}

// Working catalogs, migration and detached verification use the same
// projection. A truncated name can identify a different file.
const historyColumns = `revision, ${checkedText("name")} AS name,
  ${checkedText("digest", 128)} AS digest, ${checkedText("mode", 18)} AS mode,
  bytes, width, height`;
const currentRevisions = "SELECT MAX(revision) FROM history GROUP BY history.name COLLATE BINARY";
const latestRows = `SELECT ${historyColumns} FROM history
  WHERE revision IN (${currentRevisions})
  ORDER BY history.name COLLATE BINARY`;

// References have no local bytes to probe. Check their metadata by the
// same rules as managed revisions, including retired entries. Detect NUL
// in SQLite before the driver can truncate it to a valid-looking prefix.
async function validateSnapshotHistory(db: DatabaseSync, signal?: AbortSignal) {
  let revisions = 0,
    references = 0;
  const rows = db.prepare(`
    SELECT ${historyColumns}
    FROM history ORDER BY revision
  `);
  for (const row of rows.iterate()) {
    const { revision, name, digest, mode, bytes, width, height } = row;
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !relativeFilename(name) ||
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      (mode !== "copy" && mode !== "reference") ||
      typeof bytes !== "number" ||
      bytes < 1 ||
      bytes > maxImage ||
      typeof width !== "number" ||
      width < 1 ||
      typeof height !== "number" ||
      height < 1 ||
      width * height > 48_000_000
    )
      throw Error("Invalid snapshot revision.");
    if (mode === "reference") references++;
    if (++revisions % 256 === 0) await setImmediate(undefined, { signal });
    signal?.throwIfAborted();
  }
  return { revisions, references };
}

// A catalog digest identifies a byte stream. It cannot tell us whether
// the saved jobs can be resumed safely. Check only the frozen metadata,
// including superseded prior revisions, without touching external inputs.
async function snapshotQueueSize(db: DatabaseSync, signal?: AbortSignal) {
  if (!hasCopyQueue(db)) return 0;
  // node:sqlite may truncate text at NUL. Check the original SQL values
  // before accepting a shortened path, job key or checksum.
  const jobs = db.prepare(`
    SELECT ${checkedText("q.id")} AS id, ${checkedText("q.name")} AS name,
      ${checkedText("q.digest", 128)} AS digest,
      CASE WHEN q.prior IS NULL THEN 1
           WHEN octet_length(q.name) <= ${maxCatalogText} AND octet_length(h.name) <= ${maxCatalogText}
           THEN q.name = h.name COLLATE BINARY END AS validPrior
    FROM copy_queue AS q LEFT JOIN history AS h ON h.revision = q.prior
    ORDER BY q.id COLLATE BINARY
  `);
  let previous: string | undefined;
  let batch = 0;
  let pages = 0;
  for (const row of jobs.iterate()) {
    if (previous !== row.id) batch = 0;
    if (
      typeof row.id !== "string" ||
      !row.id ||
      ++batch > 4096 ||
      !relativeFilename(row.name) ||
      typeof row.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(row.digest) ||
      !row.validPrior
    )
      throw Error("Invalid snapshot queue entry.");
    previous = row.id;
    if (++pages % 256 === 0) await setImmediate(undefined, { signal });
    signal?.throwIfAborted();
  }
  return pages;
}

function checkBinding(db: DatabaseSync, key?: string) {
  // Some node:sqlite versions return only the prefix before an embedded NUL.
  const binding = db
    .prepare(
      `SELECT ${checkedText("fingerprint", 128)} AS fingerprint FROM source_binding WHERE slot=1`,
    )
    .get()?.fingerprint;
  if (typeof binding !== "string" || !/^[a-f0-9]{64}$/.test(binding))
    throw Error("Invalid desktop source binding. Recover the catalog before importing.");
  if (key && key !== binding)
    throw Error(
      "This catalog belongs to a different source. Reopen without a source to read managed copies.",
    );
  return binding;
}

// V1 did not store the root. Only migrate when all current files match their
// recorded bytes. Earlier revisions may legitimately no longer exist there.
async function verifyLegacySource(db: DatabaseSync, input: string) {
  const scanned = new Map<string, Stats>();
  for (const { name, digest, mode } of db.prepare(latestRows).all()) {
    try {
      if (typeof name !== "string" || (mode !== "reference" && mode !== "copy"))
        throw Error("Invalid catalog entry.");
      const { bytes, info } = await readRegular(input, name);
      if (sha(bytes) !== digest) throw Error("Image mismatch.");
      scanned.set(name, info);
    } catch (error) {
      throw Error(
        "Could not confirm the v1 source. Reconnect the original files or open without a source to read managed copies.",
        { cause: error },
      );
    }
  }
  return scanned;
}

function bindCatalog(
  db: DatabaseSync,
  key: string,
  version: number,
  snapshot: unknown,
  recheckSource: () => void,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      db.prepare("PRAGMA data_version").get()?.data_version !== snapshot ||
      db.prepare("PRAGMA user_version").get()?.user_version !== version
    )
      throw Error("Catalog changed while checking the source. Reopen it.");
    if (version === 0)
      db.exec(`
      CREATE TABLE history (
        revision INTEGER PRIMARY KEY,
        name TEXT NOT NULL, digest TEXT NOT NULL, mode TEXT NOT NULL,
        bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX by_path ON history(name, revision);
    `);
    db.exec(`CREATE TABLE source_binding (
      slot INTEGER PRIMARY KEY CHECK(slot=1),
      fingerprint TEXT NOT NULL
    ) STRICT`);
    db.prepare("INSERT INTO source_binding VALUES(1,?)").run(key);
    recheckSource();
    db.exec("PRAGMA user_version=2; COMMIT");
  } catch (error) {
    // A WAL write failure can end the transaction inside COMMIT.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

// One catalog per source tree. History remains queryable even if a later
// version appears at the same relative path. No automatic object deletion.
// A restart must not sweep .incoming-* files. Staging precedes BEGIN IMMEDIATE,
// so even the SQLite writer can see an active copy from another worker. There
// is no owner record for these names. Safe reclamation would require durable
// file identities and a lock held by every producer throughout staging.
// Omit source to read managed copies without binding or migrating the catalog.
// Background resumes must never initialize or migrate a catalog.
export async function openLocalLibrary(
  directory: string,
  source?: string,
  intent: "open" | "resume" = "open",
  watchedRoot?: BigIntStats,
  expectedCatalog?: CatalogPin,
) {
  const root = await realpath(directory);
  const folder = lstatSync(root, { bigint: true });
  if (expectedCatalog) checkCatalogPin(directory, expectedCatalog);
  const input =
    source === undefined
      ? undefined
      : await realpath(source).catch((error) => {
          if (!["ENOENT", "ENODEV", "ENOTDIR"].includes(error.code)) throw error;
          return undefined;
        });
  const sourceRoot = input ? await lstat(input, { bigint: true }) : undefined;
  // Reject a substituted watch root before a fresh catalog can be bound
  // to the wrong source, even when every relative filename matches.
  if (watchedRoot && (!sourceRoot || input !== source || !sameIdentity(watchedRoot, sourceRoot)))
    throw new SourceUnavailable("Watched source changed. Reconnect the original folder.");
  if (sourceRoot && !sourceRoot.isDirectory()) throw Error("Choose a source directory.");
  // Keep the absolute path out of the catalog. A replacement drive or a
  // different directory mounted at the same path must not retarget references.
  const key = sourceRoot && input ? sourceFingerprint(input, sourceRoot) : undefined;
  async function connectedSource() {
    if (!input || !sourceRoot) throwSourceUnavailable();
    if (!sameIdentity(sourceRoot, await lstat(input, { bigint: true }).catch(throwSourceUnavailable)))
      throw new SourceUnavailable("Source volume changed. Reopen the catalog.");
    return input;
  }
  if (input && (inside(root, input) || inside(input, root)))
    throw Error("Use separate storage and input trees.");
  const objects = join(root, "objects");
  const catalog = join(root, "catalog.sqlite");
  // Open disconnected catalogs read-only. A missing input must never create
  // an empty catalog in an unintended location.
  let existing: BigIntStats | undefined;
  for (const path of [catalog, catalog + "-wal", catalog + "-shm", catalog + "-journal"]) {
    const info = await lstat(path, { bigint: true }).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (info && !info.isFile()) throw Error("Linked or invalid catalog file.");
    if (path === catalog) existing = info;
    else if (info && !existing) throw Error("Missing desktop catalog. Keep its recovery files.");
  }
  if (!existing) {
    if (intent === "resume") throw Error("Missing desktop catalog. Reconnect before resuming.");
    await connectedSource();
    // A partial transfer can leave just the object tree or just the
    // unpublished SQLite image. Neither directory is a new library.
    const pending = join(root, ".pending.sqlite");
    for (const path of [
      objects,
      pending,
      pending + "-wal",
      pending + "-shm",
      pending + "-journal",
    ]) {
      if (lstatSync(path, { throwIfNoEntry: false }))
        throw Error("Missing desktop catalog. Recover the index before importing.");
    }
    checkCatalogDestination(root);
  }
  // A post-open stat alone can attach the first database handle to
  // the second catalog's object directory. Check both sides of open.
  function checkCatalogFile() {
    if (realpathSync.native(directory) !== root ||
        !sameIdentity(folder, lstatSync(root, { bigint: true })) ||
        (existing && !sameIdentity(existing, lstatSync(catalog, { bigint: true }))))
      throw Error("Catalog file changed. Reopen the catalog.");
  }
  checkCatalogFile();
  if (expectedCatalog) checkCatalogPin(directory, expectedCatalog);
  const db = new DatabaseSync(catalog, { readOnly: !input });
  try {
    const created = !existing;
    existing ??= lstatSync(catalog, { bigint: true });
    checkCatalogFile();
    db.exec("PRAGMA busy_timeout=3000;");
    registerCatalogText(db);
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (intent === "resume" && version !== 2)
      throw Error("Open the current desktop catalog before resuming copies.");
    if (version !== 0 && version !== 1 && version !== 2)
      throw Error("Unsupported desktop catalog version.");
    if (version === 0 && (!created || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()))
      throw Error("Unrecognized desktop catalog.");
    if (version !== 0) {
      checkHistory(db);
      // Preserve disconnected access to managed images even when a queue
      // needs recovery. Validate before attaching a source or migrating v1.
      if (input) hasCopyQueue(db);
    }
    const binding = version === 2 ? checkBinding(db, key) : key;
    checkCatalogFile();
    let snapshot = db.prepare("PRAGMA data_version").get()?.data_version;
    const legacy = version === 1 && input ? await verifyLegacySource(db, input) : undefined;
    if (input && intent === "open") await mkdir(objects, { recursive: true, mode: 0o700 });
    const objectRoot = await lstat(objects, { bigint: true });
    if (!objectRoot.isDirectory() || (await realpath(objects)) !== objects)
      throw Error("Linked or invalid object directory.");
    checkCatalogFile();
    if (expectedCatalog) checkCatalogPin(directory, expectedCatalog);
    function checkObjectRoot() {
      // A link back to a moved directory leaves all child identities intact.
      if (!sameIdentity(objectRoot, lstatSync(objects, { bigint: true })))
        throw Error("Object directory changed. Reopen the catalog.");
    }
    if (input && key) {
      // Changing a standalone v1 snapshot to WAL would invalidate the
      // data_version captured before checking the source. Preserve its
      // journal through migration. The next normal v2 open can enable WAL.
      if (intent === "open" && version !== 1) db.exec("PRAGMA journal_mode=WAL;");
      db.exec("PRAGMA synchronous=FULL;");
      if (version === 0) snapshot = db.prepare("PRAGMA data_version").get()?.data_version;
      if (version !== 2) {
        await connectedSource();
        bindCatalog(db, key, version, snapshot, () => {
          // The source can change while checking other files or waiting
          // for SQLite. Roll back the binding before bumping user_version.
          if (legacy) checkSourceSnapshot(input, legacy);
        });
        legacy?.clear();
      }
    }
    const latest = db.prepare(
      `SELECT ${historyColumns} FROM history WHERE history.name=? COLLATE BINARY ORDER BY revision DESC LIMIT 1`,
    );
    const add = db.prepare(
      "INSERT INTO history(name,digest,mode,bytes,width,height) VALUES (?,?,?,?,?,?)",
    );
    // Keep the optional queue beside history so a successful import can
    // consume its request atomically. Offline opens never create the table.
    function checkQueueId(id: string) {
      if (typeof id !== "string" || !id || id.length > maxCatalogText || id.includes("\0") || /[\uD800-\uDFFF]/u.test(id))
        throw Error("Invalid queued copy.");
    }
    // During a drain, probe the primary key instead of grouping every pending
    // page for each failed job. Another writer can consume it between checks.
    function hasPendingCopy(id: string) {
      checkQueueId(id);
      return (
        hasCopyQueue(db) &&
        !!db.prepare("SELECT 1 FROM copy_queue WHERE id=? COLLATE BINARY LIMIT 1").get(id)
      );
    }
    function pendingCopies() {
      if (!hasCopyQueue(db)) return [];
      // A damaged ID must never be returned as a valid prefix to a worker.
      const jobs = db.prepare(`
        SELECT ${checkedText("q.id")} AS id, count(*) AS pages
        FROM copy_queue AS q GROUP BY q.id COLLATE BINARY ORDER BY min(q.rowid)
      `);
      const pending = [];
      for (const job of jobs.iterate()) {
        if (typeof job.id !== "string") throw Error("Invalid queued copy.");
        pending.push(job);
      }
      return pending;
    }
    function checkWatchQueue() {
      const jobs = pendingCopies();
      if (!jobs.length) return;
      checkInventoryRoots();
      throw new WatchQueueBusy(jobs.length, jobs.reduce((n, row) => n + Number(row.pages), 0));
    }
    // The scan happens outside SQLite's write lock. Check file identities
    // and the source root just before committing either a job or a batch.
    function checkSourceSnapshot(source: string, scanned: Map<string, Stats>) {
      // A junction to a moved folder preserves both the source root and
      // every leaf inode. Recheck canonical paths once per containing folder.
      const checked = new Set<string>();
      for (const [name, info] of scanned) {
        const path = join(source, name);
        const parent = dirname(path);
        if (!checked.has(parent)) {
          if (realpathSync.native(parent) !== parent)
            throw Error("Source changed during import. Retry the batch.");
          checked.add(parent);
        }
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (!current || !sameFile(info, current))
          throw Error("Source changed during import. Retry the batch.");
      }
      if (!sourceRoot || !sameIdentity(sourceRoot, lstatSync(source, { bigint: true })))
        throw new SourceUnavailable("Source volume changed. Reopen the catalog.");
    }
    // The first write to a standalone snapshot can admit or cancel a
    // request as well as publish one. Switch only just before writing,
    // to avoid a hot rollback journal that needs a writable reopen.
    function prepareWrite(signal?: AbortSignal, pollStop?: () => void) {
      checkCatalogFile();
      if (intent !== "resume" || db.isTransaction) return;
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal") return;
      pollStop?.();
      signal?.throwIfAborted();
      if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal")
        throw Error("Cannot write to the restored catalog without WAL.");
    }
    async function queueCopy(names: string[], signal?: AbortSignal) {
      if (!names.length) throw Error("Invalid copy request.");
      signal?.throwIfAborted();
      const selected = selectionPaths(names);
      const source = await connectedSource();
      const id = randomUUID();
      // Pin paths, bytes and revisions before accepting deferred work.
      const entries = selected.map((name) => ({
        name,
        prior: latest.get(name)?.revision ?? null,
        digest: "",
      }));
      const { scanned, read } = await prepareSelection(source, selected, signal);
      for (const entry of entries) {
        signal?.throwIfAborted();
        const bytes = await read(entry.name);
        requireImage(bytes);
        entry.digest = sha(bytes);
      }
      signal?.throwIfAborted();
      prepareWrite(signal);
      db.exec("BEGIN IMMEDIATE");
      try {
        signal?.throwIfAborted();
        checkBinding(db, key);
        db.exec(
          "CREATE TABLE IF NOT EXISTS copy_queue (id TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, prior INTEGER, PRIMARY KEY(id,name)) STRICT",
        );
        hasCopyQueue(db);
        const addPage = db.prepare("INSERT INTO copy_queue(id,name,digest,prior) VALUES (?,?,?,?)");
        for (const { name, digest, prior } of entries) {
          if ((latest.get(name)?.revision ?? null) !== prior)
            throw Error("Catalog changed while queueing. Retry the copy.");
          addPage.run(id, name, digest, prior);
        }
        checkSourceSnapshot(source, scanned);
        checkCatalogFile();
        db.exec("COMMIT");
        return id;
      } catch (error) {
        // SQLITE_FULL can already have rolled back the transaction.
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    }
    function cancelCopy(id: string) {
      if (!key) throw Error("Reconnect the source before cancelling.");
      checkBinding(db, key);
      checkCatalogFile();
      if (!hasPendingCopy(id)) return 0;
      prepareWrite();
      return db.prepare("DELETE FROM copy_queue WHERE id=? COLLATE BINARY").run(id).changes;
    }
    async function resumeCopy(
      id: string,
      signal?: AbortSignal,
      progress?: (done: number) => void,
      pollStop?: () => void,
    ) {
      signal?.throwIfAborted();
      checkQueueId(id);
      await connectedSource();
      if (!hasCopyQueue(db)) throw Error("Unknown or completed copy.");
      // Validate the whole plan before touching any input. A superseded prior
      // is valid only when it still identifies this exact path. Use zero for
      // a broken revision so NULL can retain its meaning of no prior image.
      const rows = db.prepare(`
        SELECT ${checkedText("q.id")} IS NOT NULL AS validId, ${checkedText("q.name")} AS name,
          ${checkedText("q.digest", 128)} AS digest,
          CASE WHEN q.prior IS NULL THEN NULL
            WHEN q.prior BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
              AND ${checkedText("q.name")} = ${checkedText("h.name")} COLLATE BINARY
              THEN q.prior ELSE 0 END AS prior
        FROM copy_queue AS q LEFT JOIN history AS h ON h.revision=q.prior
        WHERE q.id=? COLLATE BINARY ORDER BY q.rowid LIMIT 4097
      `);
      const expected = new Map<string, { digest: string; prior: number | null }>();
      for (const row of rows.iterate(id)) {
        const { name, digest, prior } = row;
        if (
          !row.validId ||
          expected.size >= 4096 ||
          !relativeFilename(name) ||
          expected.has(name) ||
          typeof digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(digest) ||
          (prior !== null && (typeof prior !== "number" || prior < 1))
        )
          throw Error("Invalid queued copy.");
        expected.set(name, { digest, prior });
      }
      if (!expected.size) throw Error("Unknown or completed copy.");
      // A replacement plan can have the same job key and page count.
      // Compare ordered metadata again while holding the publication lock.
      function checkPlan() {
        const pages = expected.entries();
        for (const row of rows.iterate(id)) {
          const page = pages.next();
          if (
            page.done ||
            !row.validId ||
            row.name !== page.value[0] ||
            row.digest !== page.value[1].digest ||
            row.prior !== page.value[1].prior
          )
            throw Error("Queued copy changed. Review the current request.");
        }
        // A removed tail or cancelled job is caught by the DELETE count.
      }
      try {
        return await importBatch([...expected.keys()], "copy", signal, progress, {
          id,
          expected,
          checkPlan,
          pollStop,
        });
      } catch (error) {
        // A remount during the scan or SQLite lock wait can first appear
        // as a missing page. Pause this drain before starting another job.
        if (!signal?.aborted && !storageFailure(error)) await connectedSource();
        throw error;
      }
    }
    function ingest(
      names: string[],
      mode: Mode,
      signal?: AbortSignal,
      progress?: (done: number) => void,
    ) {
      return importBatch(names, mode, signal, progress);
    }
    async function importBatch(
      selection: string[],
      mode: Mode,
      signal?: AbortSignal,
      progress?: (done: number) => void,
      request?:
        | "watch"
        | {
            id: string;
            expected: Map<string, { digest: unknown; prior: unknown }>;
            checkPlan: () => void;
            pollStop?: () => void;
          },
    ) {
      if (mode !== "copy" && mode !== "reference") throw Error("Unknown storage mode.");
      const queued = request === "watch" ? undefined : request;
      const names = queued ? selection : selectionPaths(selection);
      checkCatalogFile();
      if (mode === "copy") checkObjectRoot();
      const source = await connectedSource();
      checkBinding(db, key);
      const singleWatch = request === "watch" && names.length === 1;
      const watched = singleWatch ? latest.get(names[0]) : undefined;
      const priorRevisions = new Map(
        names.map((name) => [name, singleWatch ? watched?.revision : latest.get(name)?.revision]),
      );
      const pending: Entry[] = [];
      const { scanned, read } = await prepareSelection(source, names, signal);
      const managed = new Map<string, Stats>();
      for (const name of names) {
        signal?.throwIfAborted();
        const bytes = await read(name);
        const dimensions = requireImage(bytes);
        const digest = sha(bytes);
        if (queued && queued.expected.get(name)?.digest !== digest)
          throw Error("Queued image changed. Restore the original or queue a new copy.");
        // Reference scans keep unchanged managed revisions. Verify their
        // object too, rebuilding only a missing file from matching bytes.
        const prior = request === "watch" && mode === "reference" ? latest.get(name) : undefined;
        const retained = prior?.mode === "copy" && prior.digest === digest;
        if (retained) {
          checkObjectRoot();
          if (
            prior.bytes !== bytes.length ||
            prior.width !== dimensions.width ||
            prior.height !== dimensions.height
          )
            throw Error("Catalog metadata does not match the image.");
        }
        if ((mode === "copy" || retained) && !managed.has(digest))
          managed.set(digest, await persist(objects, digest, bytes, checkObjectRoot, signal));
        pending.push({ name, digest, mode, bytes: bytes.length, ...dimensions });
        if (progress) ignoreObserverRejection(progress(pending.length));
      }
      signal?.throwIfAborted();
      // Retry can find complete objects from an interrupted or failed
      // publication. Sync once per batch, including when every file exists.
      if (managed.size && process.platform === "linux") {
        await syncDirectory(objects);
        await syncDirectory(root);
        signal?.throwIfAborted();
      }
      // An unchanged watched page needs a consistent read. Keep verifying
      // the source and any managed object, including repair and sync above.
      // If a competing writer changed the page, never upgrade this read.
      const verifyOnly =
        watched &&
        watched.digest === pending[0].digest &&
        (watched.mode === mode || watched.mode === "copy");
      if (!verifyOnly) prepareWrite(signal, queued?.pollStop);
      db.exec(verifyOnly ? "BEGIN" : "BEGIN IMMEDIATE");
      try {
        // SQLite waits synchronously for another writer. The worker cannot
        // deliver its normal abort event until this transaction returns.
        queued?.pollStop?.();
        signal?.throwIfAborted();
        checkBinding(db, key);
        // Another host can enqueue pages after a watch scan starts. Check
        // under the write lock before a new revision can invalidate the job.
        if (request === "watch") checkWatchQueue();
        // A cancelled or competing worker cannot publish stale results.
        queued?.checkPlan();
        if (queued && cancelCopy(queued.id) !== names.length)
          throw Error("Queued copy was cancelled or completed elsewhere.");
        let saved = 0;
        for (const item of pending) {
          const prior = latest.get(item.name);
          // An automatic reference scan must not demote an unchanged
          // managed page. Explicit imports still honor either choice.
          if (
            prior?.digest === item.digest &&
            (prior.mode === mode || (request === "watch" && prior.mode === "copy"))
          )
            continue;
          if (queued && (prior?.revision ?? null) !== queued.expected.get(item.name)?.prior)
            throw Error("Queued revision changed. Review the current catalog.");
          if (verifyOnly || prior?.revision !== priorRevisions.get(item.name))
            throw Error("Catalog changed during import. Retry the batch.");
          add.run(item.name, item.digest, mode, item.bytes, item.width, item.height);
          saved++;
        }
        // BEGIN IMMEDIATE can wait for another writer. Revalidate after that
        // wait for both copies and references. Only bounded metadata checks
        // run inside this transaction, never asynchronous reads or hashing.
        for (const [digest, info] of managed) {
          const current = lstatSync(join(objects, digest), { throwIfNoEntry: false });
          if (!current || !sameFile(info, current))
            throw Error("Stored object changed during import. Retry the batch.");
        }
        checkSourceSnapshot(source, scanned);
        if (mode === "copy" || managed.size) checkObjectRoot();
        checkCatalogFile();
        queued?.pollStop?.();
        signal?.throwIfAborted();
        db.exec("COMMIT");
        return saved;
      } catch (error) {
        // SQLITE_FULL can already have rolled back the transaction.
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    }
    function list(limit = -1) {
      const rows = db.prepare(latestRows + " LIMIT ?").all(limit);
      if (rows.some(({ name, digest, mode }) => name === null || digest === null || mode === null))
        throw Error("Invalid offline catalog entry.");
      return rows;
    }
    async function read(revision: number, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const row = db.prepare(`SELECT ${historyColumns} FROM history WHERE revision=?`).get(revision);
      if (!row || typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest))
        throw Error("Unknown image.");
      if ((row.mode !== "copy" && row.mode !== "reference") || typeof row.name !== "string")
        throw Error("Invalid catalog entry.");
      if (row.mode === "reference" && key) checkBinding(db, key);
      if (row.mode === "copy") checkObjectRoot();
      const { bytes } =
        row.mode === "copy"
          ? await readRegular(objects, row.digest, signal)
          : await readRegular(await connectedSource(), row.name, signal);
      // An open file can still return the original bytes when its root was
      // replaced during the read. Recheck the approved tree before hashing.
      signal?.throwIfAborted();
      if (row.mode === "copy") checkObjectRoot();
      else await connectedSource();
      signal?.throwIfAborted();
      if (sha(bytes) !== row.digest)
        throw Error("Image changed or damaged. Original catalog entry retained.");
      const size = imageDimensions(bytes);
      if (
        !size ||
        size.width !== row.width ||
        size.height !== row.height ||
        bytes.length !== row.bytes
      )
        throw Error("Catalog metadata does not match the image.");
      return bytes;
    }
    // Host-only recovery copy. The browser transfer deliberately omits prior
    // revisions and pending jobs. SQLite backup includes committed WAL frames
    // and the source binding. References and queued inputs remain external.
    async function createSnapshot(
      parent: string,
      options: {
        signal?: AbortSignal;
        onCopy?: (count: number) => void;
      } = {},
    ) {
      const { signal, onCopy } = options;
      signal?.throwIfAborted();
      checkInventoryRoots();
      const base = await realpath(parent);
      if (inside(root, base) || (input && inside(input, base)))
        throw Error("Select a backup location outside the library and source.");
      checkCatalogDestination(base, input ? undefined : binding);
      const directory = await mkdtemp(join(base, "vitrine-snapshot-"));
      const target = join(directory, "objects");
      const stage = join(directory, ".pending.sqlite");
      await mkdir(target, { mode: 0o700 });
      const destination = await lstat(target, { bigint: true });
      // Cleanup still needs to check ownership after an aborted write.
      // Keep cancellation separate so it cannot strand our own stage.
      function checkDestination() {
        if (
          !sameIdentity(destination, lstatSync(target, { bigint: true })) ||
          realpathSync.native(target) !== target
        )
          throw Error("Snapshot destination changed.");
      }
      function check() {
        signal?.throwIfAborted();
        checkDestination();
      }
      function checkSidecars(file: string) {
        for (const suffix of ["-journal", "-wal", "-shm"]) {
          if (lstatSync(file + suffix, { throwIfNoEntry: false }))
            throw Error("Snapshot recovery file already exists.");
        }
      }
      check();
      const reserved = await open(stage, "wx", 0o600);
      const owner = await reserved.stat().finally(() => reserved.close());
      function checkStage() {
        check();
        const file = lstatSync(stage);
        if (!file.isFile() || file.nlink !== 1 || !sameIdentity(owner, file))
          throw Error("Staged catalog changed.");
        checkSidecars(stage);
        return file;
      }
      checkStage();
      await backup(db, stage, { progress: check });
      checkStage();
      // Backup includes committed WAL frames but inherits the WAL header.
      // Only the staged copy should open without creating -wal and -shm
      // files on read-only media. Keep the live catalog in its original mode.
      const standalone = new DatabaseSync(pathToFileURL(stage).href + "?mode=rw");
      try {
        if (standalone.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete")
          throw Error("Could not prepare a standalone snapshot.");
      } finally {
        standalone.close();
      }
      const staged = checkStage();
      const catalogDigest = await hashCatalog(stage, signal);
      if (!sameFile(staged, checkStage())) throw Error("Staged catalog changed.");
      const copied = new DatabaseSync(pathToFileURL(stage).href + "?immutable=1", {
        readOnly: true,
      });
      const saved = new Map<string, { info: Stats; shape: string }>();
      let revisions = 0,
        references = 0,
        queued = 0,
        bytes = 0;
      try {
        registerCatalogText(copied);
        if (copied.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw Error("Snapshot catalog failed verification.");
        // The connected host binds to v2. Disconnected v1 must stay v1.
        const expectedVersion = input ? 2 : version;
        if (copied.prepare("PRAGMA user_version").get()?.user_version !== expectedVersion)
          throw Error("Snapshot catalog version changed. Reopen the catalog.");
        if (expectedVersion === 2) checkBinding(copied, binding);
        checkHistory(copied);
        queued = await snapshotQueueSize(copied, signal);
        // Reject malformed metadata anywhere in the frozen catalog before
        // creating the first object. Stream both passes in revision order.
        ({ revisions, references } = await validateSnapshotHistory(copied, signal));
        const rows = copied.prepare(
          "SELECT mode, digest, bytes, width, height FROM history ORDER BY revision",
        );
        let scanned = 0;
        for (const row of rows.iterate()) {
          signal?.throwIfAborted();
          // References and repeated digests can skip all file I/O.
          if (++scanned % 512 === 0) {
            await setImmediate(undefined, { signal });
            check();
          }
          if (row.mode === "reference") continue;
          const { digest } = row;
          if (typeof digest !== "string") throw Error("Invalid snapshot revision.");
          const shape = JSON.stringify([row.bytes, row.width, row.height]);
          const existing = saved.get(digest);
          if (existing) {
            if (shape !== existing.shape) throw Error("Conflicting snapshot metadata.");
            continue;
          }
          // The frozen catalog determines which managed bytes to copy.
          // A concurrent writer can retire a revision or change its mode.
          // Never consult a live reference as a fallback for a lost object.
          checkObjectRoot();
          const { bytes: data } = await readRegular(objects, digest, signal);
          signal?.throwIfAborted();
          checkObjectRoot();
          if (sha(data) !== digest) throw Error("Snapshot image changed or damaged.");
          const size = requireImage(data);
          if (data.length !== row.bytes || size.width !== row.width || size.height !== row.height)
            throw Error("Snapshot metadata does not match the image.");
          check();
          const info = await persist(target, digest, data, checkDestination, signal);
          signal?.throwIfAborted();
          saved.set(digest, { info, shape });
          bytes += data.length;
          ignoreObserverRejection(onCopy?.(saved.size));
        }
      } finally {
        copied.close();
      }
      if (process.platform === "linux") await syncDirectory(target);
      check();
      // Detached verification refuses extras, including a second writer's
      // temporary files. Never publish such a copy or remove those files.
      const inventory = lstatSync(target, { bigint: true });
      for await (const entry of await opendir(target)) {
        signal?.throwIfAborted();
        if (!saved.has(entry.name)) throw Error("Unexpected files in snapshot objects.");
      }
      check();
      for (const [digest, { info }] of saved)
        if (!sameFile(info, lstatSync(join(target, digest))))
          throw Error("Snapshot object changed.");
      if (!sameInventory(inventory, lstatSync(target, { bigint: true })))
        throw Error("Snapshot object inventory changed.");
      if (!sameFile(staged, lstatSync(stage))) throw Error("Staged catalog changed.");
      // Publication is last. Never overwrite a destination or sweep a
      // partial directory which could have changed ownership.
      const published = join(directory, "catalog.sqlite");
      checkSidecars(stage);
      checkSidecars(published);
      checkInventoryRoots();
      await link(stage, published);
      // A second process may have replaced the staging name while the
      // hard link was in flight. Only retire our own link.
      if (!sameIdentity(staged, lstatSync(published))) throw Error("Published catalog changed.");
      const pending = lstatSync(stage, { throwIfNoEntry: false });
      if (pending && sameIdentity(staged, pending)) unlinkSync(stage);
      if (process.platform === "linux") {
        await syncDirectory(directory);
        await syncDirectory(base);
      }
      return {
        directory,
        catalogDigest,
        revisions,
        references,
        queued,
        bytes,
        objects: saved.size,
      };
    }
    function checkInventoryRoots() {
      checkObjectRoot();
      checkCatalogFile();
    }
    return {
      snapshot: createSnapshot,
      ingest,
      reconcileImage(name: string, mode: Mode, signal: AbortSignal) {
        return importBatch([name], mode, signal, undefined, "watch");
      },
      list,
      isCurrentCopy(name: string, revision: number, digest: string) {
        const row = latest.get(name);
        return row?.revision === revision && row.mode === "copy" && row.digest === digest;
      },
      read,
      queueCopy,
      pendingCopies,
      checkWatchQueue,
      hasPendingCopy,
      cancelCopy,
      resumeCopy,
      inventory(signal?: AbortSignal) {
        return inspectObjects(db, objects, hasCopyQueue, checkInventoryRoots, signal);
      },
      verifyCopies(signal?: AbortSignal, progress?: (checked: number) => void) {
        return verifyManaged(db, objects, checkInventoryRoots, signal, progress);
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Opt in to hashing separately from the cheap metadata inventory. Read
// each managed digest once, sharing one buffer across all revisions.
async function verifyManaged(
  db: DatabaseSync,
  objects: string,
  checkInventoryRoots: () => void,
  signal?: AbortSignal,
  progress?: (checked: number) => void,
  verifiedFiles?: Map<string, Stats>,
) {
  signal?.throwIfAborted();
  const block = Buffer.alloc(256 * 1024);
  const counts = { verified: 0, mismatched: 0, unreadable: 0 };
  async function verify(digest: string) {
    checkInventoryRoots();
    try {
      const actual = await withRegular(objects, digest, async (handle, info) => {
        const hash = createHash("sha256");
        let offset = 0;
        while (offset < info.size) {
          signal?.throwIfAborted();
          const length = Math.min(block.length, info.size - offset);
          const { bytesRead } = await handle.read(block, 0, length, offset);
          if (!bytesRead) throw Error("File changed while reading.");
          hash.update(block.subarray(0, bytesRead));
          offset += bytesRead;
        }
        return { digest: hash.digest("hex"), info };
      });
      if (actual.digest === digest) {
        counts.verified++;
        verifiedFiles?.set(digest, actual.info);
      } else counts.mismatched++;
    } catch (error) {
      signal?.throwIfAborted();
      if (storageFailure(error)) throw error;
      counts.unreadable++;
    }
    signal?.throwIfAborted();
    checkInventoryRoots();
    if (progress)
      ignoreObserverRejection(progress(counts.verified + counts.mismatched + counts.unreadable));
  }
  const report = await inspectObjects(
    db,
    objects,
    hasCopyQueue,
    checkInventoryRoots,
    signal,
    verify,
  );
  return { ...report, ...counts };
}

// Keep this digest separately from the directory. A valid SQLite file may
// still be the wrong catalog or have silently lost a historical revision.
async function hashCatalog(file: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  for await (const block of createReadStream(file, { signal })) hash.update(block);
  return hash.digest("hex");
}

// Check a detached copy before its first open. An ordinary read-only open
// may create WAL sidecars. Never bypass a live WAL or try to repair it.
export async function verifyRecoverySnapshot(
  directory: string,
  expectedDigest: string,
  options: {
    signal?: AbortSignal;
    onVerified?: (count: number) => void;
    requireManagedPage?: boolean;
  } = {},
) {
  const { signal, onVerified } = options;
  signal?.throwIfAborted();
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) throw Error("Expected the saved catalog digest.");
  const root = await realpath(directory);
  const catalog = join(root, "catalog.sqlite");
  const objects = join(root, "objects");
  const original = await lstat(catalog);
  const objectRoot = await lstat(objects, { bigint: true });
  if (!original.isFile() || !objectRoot.isDirectory()) throw Error("Invalid recovery folder.");
  function checkRoots() {
    // Keep the original inventory stamp through the final per-file recheck.
    const current = lstatSync(objects, { bigint: true });
    if (!sameInventory(objectRoot, current) || !sameFile(original, lstatSync(catalog)))
      throw Error("Snapshot changed.");
  }
  function checkDetached() {
    checkRoots();
    if (
      realpathSync.native(directory) !== root ||
      realpathSync.native(catalog) !== catalog ||
      realpathSync.native(objects) !== objects
    )
      throw Error("Snapshot directory changed.");
    for (const suffix of ["-journal", "-wal", "-shm"])
      if (lstatSync(catalog + suffix, { throwIfNoEntry: false }))
        throw Error("Snapshot has SQLite recovery files. Preserve them and check a closed copy.");
  }
  checkDetached();
  if ((await hashCatalog(catalog, signal)) !== expectedDigest)
    throw Error("Snapshot catalog does not match the saved digest.");
  checkDetached();
  const db = new DatabaseSync(pathToFileURL(catalog).href + "?immutable=1", { readOnly: true });
  try {
    registerCatalogText(db);
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw Error("Snapshot catalog failed verification.");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 2) checkBinding(db);
    else if (version !== 1) throw Error("Unsupported snapshot version.");
    checkHistory(db);
    const { revisions, references } = await validateSnapshotHistory(db, signal);
    // A detached reader can only show current copies. Historical objects
    // still belong in a valid backup, even if every page is now linked.
    if (options.requireManagedPage) {
      signal?.throwIfAborted();
      const available =
        references === 0
          ? revisions > 0
          : db
              .prepare(
                `SELECT 1 FROM history WHERE revision IN (${currentRevisions}) AND mode='copy' LIMIT 1`,
              )
              .get();
      if (!available) throw Error("This snapshot contains no current managed pages.");
    }
    const queued = await snapshotQueueSize(db, signal);
    const files = new Map<string, Stats>();
    const report = await verifyManaged(db, objects, checkRoots, signal, onVerified, files);
    // In-place writes do not update the directory timestamp. Recheck files
    // seen at the start of a long scan before reporting a clean copy.
    let checked = 0;
    for (const [digest, info] of files) {
      if (++checked % 256 === 0) await setImmediate(undefined, { signal });
      if (!sameFile(info, lstatSync(join(objects, digest))))
        throw Error("Snapshot object changed.");
    }
    checkDetached();
    if (report.missing || report.mismatched || report.unreadable)
      throw Error("Managed images are missing, unreadable or damaged.");
    if (
      report.other ||
      report.staging ||
      report.referenceOnly ||
      report.queued ||
      report.unreferenced
    )
      throw Error("Unexpected files in snapshot objects. Preserve the copy and investigate.");
    return {
      revisions,
      references,
      queued,
      objects: report.verified,
    };
  } finally {
    db.close();
  }
}
