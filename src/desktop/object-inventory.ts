import { lstatSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";

const digestName = /^[a-f0-9]{64}$/;
const stageName = /^\.incoming-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

// A published digest can precede its transaction, and a staging file can
// still be in use by another worker. No count here authorizes deletion.
// The optional visitor receives only present, managed, regular objects.
export async function inspectObjects(
  db: DatabaseSync,
  root: string,
  hasCopyQueue: (db: DatabaseSync) => boolean,
  checkRoots: () => void,
  signal?: AbortSignal,
  onManaged?: (digest: string) => Promise<void>,
) {
  // Avoid holding a write lock over directory I/O. data_version sees commits
  // on other connections, total_changes sees mutations via this handle.
  function stamp() {
    checkRoots();
    const { mtimeNs, ctimeNs } = lstatSync(root, { bigint: true });
    return [
      mtimeNs,
      ctimeNs,
      db.prepare("PRAGMA data_version").get()?.data_version,
      db.prepare("SELECT total_changes() AS n").get()?.n,
    ].join("/");
  }
  // Do not keep a live SQLite cursor across a yield. A concurrent host
  // action may use this handle or close it while cancellation is delivered.
  // Seek by key so advancing through a large history never rescans a prefix.
  async function readClaims(
    start: string,
    table: "history" | "copy_queue",
    visit: (digest: string, mode: unknown) => void,
  ) {
    const limit = 512;
    const columns = table === "history" ? "digest,mode" : "digest";
    const cursor = table === "history" ? "revision" : "rowid";
    const select = `SELECT ${cursor},${columns} FROM ${table}`;
    const order = `ORDER BY ${cursor} LIMIT ${limit}`;
    const first = db.prepare(`${select} ${order}`);
    const next = db.prepare(`${select} WHERE ${cursor} > ? ${order}`);
    // Avoid allocating a dictionary per revision. Keep 64-bit cursor
    // values exact even across gaps or imported high revision numbers.
    for (const statement of [first, next]) {
      statement.setReadBigInts(true);
      statement.setReturnArrays(true);
    }
    let rows = first.all();
    for (;;) {
      for (const row of rows) {
        const digest = row[1];
        if (typeof digest !== "string" || !digestName.test(digest)) throw Error("Invalid claim.");
        visit(digest, row[2]);
      }
      if (rows.length < limit) return;
      await setImmediate(undefined, { signal });
      if (stamp() !== start) throw Error("Inventory changed.");
      rows = next.all(rows[limit - 1][0]);
    }
  }
  const result = {
    managed: 0,
    missing: 0,
    queued: 0,
    referenceOnly: 0,
    unreferenced: 0,
    unreferencedBytes: 0,
    staging: 0,
    other: 0,
  };
  const claims = new Map<string, "managed" | "queued" | "referenceOnly">();
  try {
    signal?.throwIfAborted();
    const start = stamp();
    // Count unique digests across *all* revisions, including superseded ones.
    await readClaims(start, "history", (digest, mode) => {
      if (mode !== "copy" && mode !== "reference") throw Error("Invalid history.");
      if (claims.get(digest) === "managed") return;
      if (mode === "copy") result.missing++;
      claims.set(digest, mode === "copy" ? "managed" : "referenceOnly");
    });
    signal?.throwIfAborted();
    if (hasCopyQueue(db)) {
      await readClaims(start, "copy_queue", (digest) => {
        if (claims.get(digest) !== "managed") claims.set(digest, "queued");
      });
    }
    signal?.throwIfAborted();
    if (start !== stamp()) throw Error("Inventory changed.");
    for await (const entry of await opendir(root)) {
      signal?.throwIfAborted();
      if (!entry.isFile()) result.other++;
      else if (stageName.test(entry.name)) result.staging++;
      else if (!digestName.test(entry.name)) result.other++;
      else {
        const claim = claims.get(entry.name);
        if (claim) {
          result[claim]++;
          if (claim === "managed") {
            result.missing--;
            if (onManaged) await onManaged(entry.name);
          }
        } else {
          const info = await lstat(join(root, entry.name));
          if (!info.isFile()) throw Error("Object replaced.");
          result.unreferenced++;
          result.unreferencedBytes += info.size;
          if (!Number.isSafeInteger(result.unreferencedBytes)) throw Error("Invalid size.");
        }
      }
    }
    signal?.throwIfAborted();
    if (start !== stamp()) throw Error("Inventory changed.");
    return result;
  } catch {
    signal?.throwIfAborted();
    throw Error(
      "Could not inventory managed objects. Check the catalog and retry when imports have stopped.",
    );
  }
}
