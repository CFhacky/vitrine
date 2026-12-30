// Watch only inspected folders. Recursive OS watches can follow links or
// exhaust native handles before the application can check the directory count.
import { watch, type FSWatcher } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { MAX_ENTRIES, natural, picture } from "../lib/book-import.ts";
import { selectionPaths } from "./local-library.ts";
import { SourceUnavailable, throwSourceUnavailable } from "./storage-failure.ts";

const limit = 256;
export function treeImage(name: string) {
  return !/(^|\/)\./.test(name) && picture.test(name);
}

export function watchTree(
  root: string,
  signal: AbortSignal,
  changed: () => void,
  unavailable: () => void,
) {
  const handles = new Map<string, { id: string; watcher: FSWatcher }>();
  function close() {
    for (const entry of handles.values()) entry.watcher.close();
    handles.clear();
  }
  signal.addEventListener("abort", close, { once: true });

  async function identify(path: string) {
    signal.throwIfAborted();
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || (await realpath(path)) !== path)
      throw new SourceUnavailable("A watched folder changed. Restart the watch.");
    signal.throwIfAborted();
    return info.dev + ":" + info.ino;
  }

  async function scan() {
    const dirs = [""];
    const seen = new Map<string, string>();
    const files: string[] = [];
    const keys = new Set<string>();
    let visited = 0;
    for (const prefix of dirs) {
      const path = join(root, prefix);
      const id = await identify(path);
      seen.set(path, id);
      // The caller owns the root watch. Subscribe before enumeration so
      // edits during a scan also schedule a reconciliation.
      if (prefix && handles.get(path)?.id !== id) {
        handles.get(path)?.watcher.close();
        handles.delete(path);
        // A bulk move can leave stale handles. An unseen directory will
        // be watched again before its contents are read.
        if (handles.size >= limit - 1) {
          for (const [old, entry] of handles) {
            if (!seen.has(old)) {
              entry.watcher.close();
              handles.delete(old);
              break;
            }
          }
        }
        const watcher = watch(path, changed);
        handles.set(path, { id, watcher });
        watcher.on("error", () => {
          if (!signal.aborted && handles.get(path)?.watcher === watcher) unavailable();
        });
        if ((await identify(path)) !== id) throw new SourceUnavailable("Watched folder changed.");
      }
      for await (const entry of await opendir(path)) {
        signal.throwIfAborted();
        if (++visited > MAX_ENTRIES * 4) throw new SourceUnavailable("Watch at most 16,384 folder entries.");
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        // Do not open a different file matching a lossy OS conversion.
        if (entry.name.includes("\uFFFD"))
          throw new SourceUnavailable("Rename unreadable entries before watching.");
        const name = prefix ? prefix + "/" + entry.name : entry.name;
        if (entry.isDirectory()) {
          if (dirs.length >= limit) throw new SourceUnavailable("Watch at most 256 folders including the root.");
          dirs.push(name);
        } else if (entry.isFile() && picture.test(entry.name)) {
          if (files.length >= MAX_ENTRIES) throw new SourceUnavailable("Watch at most 4,096 images.");
          const key = name.normalize("NFC").toLowerCase();
          if (keys.has(key)) throw new SourceUnavailable("Resolve duplicate image paths before watching.");
          keys.add(key);
          files.push(name);
        }
      }
    }
    for (const [path, entry] of handles) {
      if (!seen.has(path)) {
        entry.watcher.close();
        handles.delete(path);
      }
    }
    async function checkFolders() {
      for (const [path, id] of seen)
        if ((await identify(path)) !== id)
          throw new SourceUnavailable("Watched folder changed. Restart the watch.");
    }
    await checkFolders();
    selectionPaths(files, "/");
    files.sort((a, b) => natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
    return { files, checkFolders };
  }
  // Avoid exposing private paths from a native filesystem error.
  function sanitize(error: unknown): never {
    close();
    signal.throwIfAborted();
    if (error instanceof SourceUnavailable) throw error;
    throwSourceUnavailable();
  }
  return async () => {
    const { files, checkFolders } = await scan().catch(sanitize);
    return { files, checkFolders: () => checkFolders().catch(sanitize) };
  };
}
