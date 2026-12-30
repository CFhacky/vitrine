import { watchFolder } from "../src/desktop/watch-folder.ts";
// Offline development host. No web endpoint, network provider or implicit roots.
// The operator supplies a private scratch input and an unused catalog path.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { link, lstat, mkdir, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import {
  checkCatalogDestination,
  checkCatalogPin,
  openLocalLibrary,
  pinCatalog,
  selectionPaths,
  verifyRecoverySnapshot,
  WatchQueueBusy,
} from "../src/desktop/local-library.ts";
import { runQueuedCopies } from "../src/desktop/copy-worker.ts";
import { storageFailure } from "../src/desktop/storage-failure.ts";
import { previewTransfer } from "../src/desktop/transfer.ts";
import { MAX_ENTRIES, natural, picture } from "../src/lib/book-import.ts";

const [action, ...args] = process.argv.slice(2);
const control = new AbortController();
const { signal } = control;
process.on("SIGINT", () => control.abort());
const output = (value) => console.log(JSON.stringify(value));
class Guidance extends Error {}
function requireOutside(parent, target) {
  const path = relative(parent, target);
  if (!(isAbsolute(path) || path === ".." || path.startsWith(".." + sep)))
    throw new Guidance("Choose a location outside the input and catalog.");
}

// Selection and verification can take minutes. Pin the parent before
// either pass and check it before creating, publishing or removing files.
async function destinationParent(path) {
  const parent = await realpath(dirname(path));
  checkCatalogDestination(parent);
  const before = await lstat(parent, { bigint: true });
  function check() {
    const now = lstatSync(parent, { bigint: true });
    if (
      !now.isDirectory() ||
      now.dev !== before.dev ||
      now.ino !== before.ino ||
      realpathSync.native(parent) !== parent
    )
      throw new Guidance("Destination folder changed. Check the location and retry.");
  }
  return { parent, check };
}

async function select(root) {
  const names = [];
  let ignored = 0,
    visited = 0;
  const distinct = new Set();
  const dirs = [""];
  while (dirs.length) {
    signal.throwIfAborted();
    const prefix = dirs.pop();
    const dir = resolve(root, prefix);
    if ((await realpath(dir)) !== dir) throw new Guidance("A folder link changed the selection.");
    for await (const item of await opendir(dir)) {
      signal.throwIfAborted();
      if (++visited > MAX_ENTRIES * 4)
        throw new Guidance("Choose a smaller folder with fewer than 16,384 entries.");
      const name = prefix + item.name;
      if (item.name.startsWith(".") || item.isSymbolicLink()) ignored++;
      else if (item.isDirectory()) dirs.push(name + "/");
      else if (!item.isFile() || !picture.test(item.name)) ignored++;
      else {
        if (names.length === MAX_ENTRIES) throw new Guidance("Choose at most 4,096 images.");
        const key = name.normalize("NFC").toLowerCase();
        if (distinct.has(key)) throw new Guidance("Resolve duplicate image paths before staging.");
        distinct.add(key);
        names.push(name);
      }
    }
  }
  if (!names.length) throw new Guidance("Choose a folder containing supported images.");
  names.sort((a, b) => natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
  return { names, ignored };
}

async function stage(input, destination) {
  const source = await realpath(input);
  const identity = await lstat(source, { bigint: true });
  const root = resolve(destination);
  const { parent, check } = await destinationParent(root);
  const directory = join(parent, basename(root));
  requireOutside(source, directory);
  const { names, ignored } = await select(source);
  selectionPaths(names);
  signal.throwIfAborted();
  check();
  // No reuse, automatic migration or cleanup of an existing catalog.
  await mkdir(directory, { mode: 0o700 });
  check();
  const db = await openLocalLibrary(directory, source, "open", identity);
  try {
    if (action === "reference") {
      const pages = await db.ingest(names, "reference", signal);
      output({ state: "referenced", pages, ignored });
      return;
    }
    await db.queueCopy(names, signal);
    output({ state: "queued", pages: names.length, ignored });
  } finally {
    db.close();
  }
}

function pendingCounts(db) {
  const jobs = db.pendingCopies();
  return {
    pendingJobs: jobs.length,
    pendingPages: jobs.reduce((n, row) => n + Number(row.pages), 0),
  };
}

async function resume(input, directory) {
  const pin = pinCatalog(directory);
  const source = await realpath(input);
  const results = await runQueuedCopies({ directory, source, pin }, signal, (event) => {
    if (event.state !== "preparing" || event.pages === event.total || event.pages % 32 === 0)
      output(event);
  }).catch((error) => {
    // A cooperative stop rejects with this exact reason after worker exit.
    // Preserve all other failures, including a lost catalog connection.
    if (!signal.aborted || error !== signal.reason) throw error;
  });
  // A storage failure stops the worker before it visits the remaining
  // jobs. Report the actual queue, including requests added during the run.
  const db = await openLocalLibrary(directory, undefined, "resume", undefined, pin);
  let counts;
  try {
    counts = pendingCounts(db);
  } finally {
    db.close();
  }
  // A disconnected volume may have been replaced by another valid catalog.
  checkCatalogPin(directory, pin);
  if (signal.aborted) {
    // No complete result list exists. Report only the durable queue.
    output({ state: "interrupted", ...counts });
    signal.throwIfAborted();
  }
  output({
    state: "finished",
    saved: results.reduce((n, r) => n + r.pages, 0),
    pending: counts.pendingJobs,
    ...counts,
  });
  if (counts.pendingJobs) process.exitCode = 1;
}

async function transfer(db, directory, name, title, pin) {
  const path = resolve(name);
  if (!/\.vitrine$/i.test(path)) throw new Guidance("Use a new .vitrine filename.");
  const { parent, check } = await destinationParent(path);
  // Keep the requested location and the original catalog pinned across
  // the separate bookmark read. Two books can share a revision and page.
  checkCatalogPin(directory, pin);
  requireOutside(pin.root, parent);
  const file = join(parent, basename(path));
  let position;
  if (action === "transfer-position") {
    const { openResumableBook } = await import("../src/desktop/offline-resume.ts");
    const book = await openResumableBook(pin.root);
    try {
      position = book.transferPosition();
      if (!position)
        throw new Guidance("No current reading position. Confirm the page or use transfer without progress.");
    } finally {
      book.close();
    }
  }
  checkCatalogPin(directory, pin);
  const data = await previewTransfer(db, title, signal, position);
  checkCatalogPin(directory, pin);
  signal.throwIfAborted();
  const pending = join(parent, ".vitrine-export-" + randomUUID());
  check();
  const handle = await open(pending, "wx+", 0o600);
  let stat;
  function owned(path) {
    check();
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || stat.dev !== info.dev || stat.ino !== info.ino)
      throw new Guidance("Transfer location changed. Keep the catalog and check the destination.");
    return info;
  }
  async function digest() {
    const readback = createHash("sha256");
    const stream = handle.createReadStream({ start: 0, end: data.size - 1, autoClose: false, signal });
    for await (const part of stream) readback.update(part);
    signal.throwIfAborted();
    return readback.digest("hex");
  }
  try {
    stat = await handle.stat({ bigint: true });
    owned(pending);
    const hash = createHash("sha256");
    for await (const part of data.stream()) {
      signal.throwIfAborted();
      hash.update(part);
      await handle.writeFile(part, { signal });
    }
    await handle.sync();
    signal.throwIfAborted();
    const written = owned(pending);
    const expected = hash.digest("hex");
    const readback = await digest();
    const verified = owned(pending);
    if (
      expected !== readback ||
      verified.size !== BigInt(data.size) ||
      verified.mtimeNs !== written.mtimeNs ||
      verified.ctimeNs !== written.ctimeNs
    )
      throw new Guidance("Transfer readback failed. Keep the catalog.");
    signal.throwIfAborted();
    checkCatalogPin(directory, pin);
    await link(pending, file);
    try {
      // Linking changes ctime. A same-length write on a coarse clock can
      // preserve mtime, so verify the linked bytes on the original handle.
      const published = owned(file);
      const finalDigest = await digest();
      const final = owned(file);
      checkCatalogPin(directory, pin);
      if (
        finalDigest !== expected ||
        final.size !== verified.size ||
        final.mtimeNs !== verified.mtimeNs ||
        final.ctimeNs !== published.ctimeNs
      )
        throw new Guidance("Transfer changed during publication. Keep the catalog.");
    } catch (error) {
      // Remove only our own failed link, never a replacement at that path.
      owned(file);
      unlinkSync(file);
      throw error;
    }
  } finally {
    try {
      if (stat) {
        owned(pending);
        unlinkSync(pending);
      }
    } finally {
      await handle.close();
    }
  }
  output({ state: "transferred", bytes: data.size });
}

async function inspect(directory, destination, title) {
  const pin = action === "transfer" || action === "transfer-position" ? pinCatalog(directory) : undefined;
  const db = await openLocalLibrary(directory, undefined, "open", undefined, pin);
  try {
    if (action === "check") {
      const { verified, missing, mismatched, unreadable } = await db.verifyCopies(signal);
      const counts = pendingCounts(db);
      const references = db.list().filter((row) => row.mode === "reference").length;
      const ok = !missing && !mismatched && !unreadable;
      output({
        state: "checked",
        managedIntact: ok,
        verified,
        missing,
        mismatched,
        unreadable,
        pending: counts.pendingPages,
        ...counts,
        references,
      });
      if (!ok) process.exitCode = 1;
      return;
    }
    if (action === "snapshot") {
      const saved = await db.snapshot(destination, { signal });
      const result = await verifyRecoverySnapshot(saved.directory, saved.catalogDigest, { signal });
      output({
        state: "verified",
        folder: basename(saved.directory),
        catalogDigest: saved.catalogDigest,
        ...result,
      });
      return;
    }
    if (db.pendingCopies().length) throw new Guidance("Finish pending work before transferring.");
    await transfer(db, directory, destination, title, pin);
  } finally {
    db.close();
  }
}

try {
  const usage = new Map([
    ["stage", 2],
    ["reference", 2],
    ["check-source", 2],
    ["watch-copy", 2],
    ["watch-reference", 2],
    ["watch-tree-copy", 2],
    ["watch-tree-reference", 2],
    ["resume", 2],
    ["check", 1],
    ["snapshot", 2],
    ["transfer", 3],
    ["transfer-position", 3],
  ]);
  if (usage.get(action) !== args.length || args.some((value) => !value.trim()))
    throw new Guidance(
      "Use stage or reference INPUT NEW_CATALOG, resume, watch-copy, watch-reference, watch-tree-copy, watch-tree-reference or check-source INPUT CATALOG, check CATALOG, snapshot CATALOG PARENT or transfer[-position] CATALOG NEW.vitrine TITLE.",
    );
  if (action === "stage" || action === "reference") await stage(...args);
  else if (action === "check-source") await checkSource(...args);
  else if (action.startsWith("watch-")) await watch(...args);
  else if (action === "resume") await resume(...args);
  else await inspect(...args);
} catch (error) {
  const message = signal.aborted
    ? "Stopped. Check the catalog before retrying."
    : error instanceof Guidance
      ? error.message
      : error.code === "EEXIST"
        ? "Destination already exists. Choose a new name."
        : storageFailure(error) === "capacity"
          ? "Not enough storage. Free space before trying again."
          : "Operation failed. Check input, catalog, permissions and available space. Preserve all existing copies.";
  console.error(message);
  process.exitCode = signal.aborted ? 130 : 1;
}
async function checkSource(input, directory) {
  const source = await realpath(input);
  const identity = await lstat(source, { bigint: true });
  const db = await openLocalLibrary(directory, source, "resume", identity);
  try {
    const current = db.list();
    let checked = 0,
      unavailable = 0;
    for (const row of current) {
      if (row.mode !== "reference") continue;
      signal.throwIfAborted();
      try {
        await db.read(Number(row.revision), signal);
        checked++;
      } catch (error) {
        signal.throwIfAborted();
        if (storageFailure(error)) throw error;
        unavailable++;
      }
    }
    // Reads use the pinned directory. The user's picker junction could
    // now lead elsewhere even though those original bytes still match.
    const currentRoot = lstatSync(source, { bigint: true });
    if (
      realpathSync.native(input) !== source ||
      currentRoot.dev !== identity.dev ||
      currentRoot.ino !== identity.ino
    )
      throw new Guidance("Source folder changed. Reconnect the original and check again.");
    output({ state: "references", checked, unavailable });
    if (unavailable) process.exitCode = 1;
  } finally {
    db.close();
  }
}

async function watch(input, directory) {
  signal.throwIfAborted();
  const complete = Promise.withResolvers();
  const stop = () => complete.resolve();
  signal.addEventListener("abort", stop, { once: true });
  process.on("SIGTERM", stop);
  let watcher;
  try {
    // A watch must never create a replacement catalog on a missing drive.
    // One failing scan stops the command. Leave every committed page intact.
    watcher = await watchFolder(
      directory,
      input,
      action.endsWith("-copy") ? "copy" : "reference",
      ({ saved, failed, missing }) =>
        output({ state: "scanned", saved, failed: failed.length, missing: missing.length }),
      (error) => complete.resolve(error),
      { existingOnly: true, tree: action.startsWith("watch-tree-") },
    );
    const failure = await complete.promise;
    if (failure) throw failure;
  } catch (error) {
    if (!(error instanceof WatchQueueBusy)) throw error;
    const { pendingJobs, pendingPages } = error;
    output({ state: "blocked", pendingJobs, pendingPages });
    throw new Guidance(error.message);
  } finally {
    await watcher?.close();
    signal.removeEventListener("abort", stop);
    process.off("SIGTERM", stop);
  }
  output({ state: "stopped" });
}
