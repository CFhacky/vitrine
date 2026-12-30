import { watch, type FSWatcher } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { selectionPaths } from "./local-library.ts";
import { SourceUnavailable, throwSourceUnavailable } from "./storage-failure.ts";

type Branch = { dev: bigint; ino: bigint; watcher: FSWatcher };
export function watchedImage(name: string, nested = false) {
  return (
    (nested || !name.includes("/")) &&
    !/(^|\/)\./.test(name) &&
    /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name)
  );
}

// The root watcher is owned by watchFolder. Subscribe to each real child
// before reading it so an arrival during enumeration schedules another
// scan. Avoid platform recursion through a directory junction.
export function observeChildren(
  root: string,
  signal: AbortSignal,
  changed: () => void,
  failed: () => void,
) {
  const branches = new Map<string, Branch>();
  function close() {
    for (const branch of branches.values()) branch.watcher.close();
    branches.clear();
  }
  signal.addEventListener("abort", close, { once: true });

  async function inspect(path: string) {
    const info = await lstat(path, { bigint: true }).catch(throwSourceUnavailable);
    if (!info.isDirectory() || (await realpath(path).catch(throwSourceUnavailable)) !== path)
      throwSourceUnavailable();
    return info;
  }
  function subscribe(path: string, dev: bigint, ino: bigint) {
    signal.throwIfAborted();
    const old = branches.get(path);
    if (old && old.dev === dev && old.ino === ino) return;
    old?.watcher.close();
    try {
      const watcher = watch(path, changed);
      watcher.on("error", () => {
        if (!signal.aborted && branches.get(path)?.watcher === watcher) failed();
      });
      branches.set(path, { dev, ino, watcher });
    } catch {
      throwSourceUnavailable();
    }
  }

  return async function scan() {
    const files: string[] = [];
    const seen = new Set<string>();
    const folders = [""];
    const keys = new Set<string>();
    let entries = 0;
    try {
      for (const prefix of folders) {
        signal.throwIfAborted();
        const path = join(root, prefix);
        const before = await inspect(path);
        if (prefix) {
          subscribe(path, before.dev, before.ino);
          seen.add(path);
        }
        for await (const entry of await opendir(path)) {
          signal.throwIfAborted();
          if (++entries > 16384) throw Error("Watch a tree with at most 16,384 entries.");
          if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
          const name = prefix ? prefix + "/" + entry.name : entry.name;
          if (entry.isDirectory()) folders.push(name);
          else if (entry.isFile() && watchedImage(name, true)) {
            if (files.length >= 4096) throw Error("Watch at most 4,096 images.");
            const key = name.normalize("NFC").toLowerCase();
            if (keys.has(key)) throw Error("Resolve duplicate image paths before watching.");
            keys.add(key);
            files.push(name);
          }
        }
        const after = await inspect(path);
        if (before.dev !== after.dev || before.ino !== after.ino) throwSourceUnavailable();
      }
      for (const [path, branch] of branches) {
        if (!seen.has(path)) {
          branch.watcher.close();
          branches.delete(path);
        }
      }
      return selectionPaths(files.sort());
    } catch (error) {
      close();
      signal.throwIfAborted();
      if (error instanceof SourceUnavailable || !(error as NodeJS.ErrnoException).code) throw error;
      throwSourceUnavailable();
    }
  };
}
