import { treeImage, watchTree } from "./watch-tree.ts";
import { ignoreObserverRejection } from "./observer.ts";
import { SourceUnavailable, storageFailure, throwSourceUnavailable } from "./storage-failure.ts";
import { watch } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { checkCatalogPin, openLocalLibrary, pinCatalog } from "./local-library.ts";

export type ScanResult = { saved: number; missing: string[]; failed: string[] };

// Catalogs can also contain manual imports and nested folders.
function watchedImage(name: string) {
  return (
    !name.startsWith(".") && !name.includes("/") && /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name)
  );
}

// Evaluate one opt-in folder per worker. Treat file events only as hints.
// Reconcile against the durable catalog after startup and a quiet period.
// Never delete an original when a rename or disconnection is observed.
export async function watchFolder(
  directory: string,
  source: string,
  mode: "copy" | "reference",
  report: (result: ScanResult) => void,
  onError: (error: unknown) => void,
  options: { existingOnly?: boolean; tree?: boolean } = {},
) {
  // The catalog checks identity when importing. Empty scans never call
  // reconcileImage, so independently verify the watched folder before reporting loss.
  // stat follows a junction back to a moved directory. Match the canonical
  // path used by the catalog binding as well as the underlying directory.
  const pin = options.existingOnly ? pinCatalog(directory) : undefined;
  const approved = await realpath(source).catch(throwSourceUnavailable);
  const identity = await stat(approved, { bigint: true }).catch(throwSourceUnavailable);
  async function checkSource() {
    const current = await stat(source, { bigint: true }).catch(throwSourceUnavailable);
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      (await realpath(source).catch(throwSourceUnavailable)) !== approved
    )
      throw new SourceUnavailable(
        "Watched source changed. Reconnect the original folder and restart the watch.",
      );
  }
  // Use the approved path throughout. Re-resolving a picker junction can
  // bind the catalog to a different tree than the one checked above.
  const db = await openLocalLibrary(
    directory,
    approved,
    options.existingOnly ? "resume" : "open",
    identity,
    pin,
  );
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let running: Promise<void> | undefined;
  const changed = () => {
    if (signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(rescan, 150);
  };
  const unavailable = () => {
    if (!signal.aborted)
      ignoreObserverRejection(
        onError(new SourceUnavailable("Source watch unavailable. Restart the watch.")),
      );
  };
  const scan = options.tree ? watchTree(approved, signal, changed, unavailable) : undefined;
  async function reconcile() {
    do {
      pending = false;
      await checkSource();
      if (pin) checkCatalogPin(directory, pin);
      const tree = await scan?.();
      const files = tree?.files ?? (await readdir(approved, { withFileTypes: true }).catch(throwSourceUnavailable))
        .filter((file) => file.isFile() && watchedImage(file.name))
        .map((file) => file.name)
        .sort();
      if (files.length > 4096) throw Error("Watch a folder containing at most 4,096 images.");
      const names = new Set(files);
      const missing = db
        .list()
        .map((entry) => String(entry.name))
        .filter((name) => (tree ? treeImage(name) : watchedImage(name)) && !names.has(name));
      const failed: string[] = [];
      let saved = 0;
      for (const name of files) {
        signal.throwIfAborted();
        try {
          saved += await db.reconcileImage(name, mode, signal);
        } catch (error) {
          signal.throwIfAborted();
          // A catalog or volume failure affects the scan. Repeating it for
          // every file can block on the same SQLite lock thousands of times.
          if (storageFailure(error)) throw error;
          failed.push(name);
        }
      }
      await checkSource();
      await tree?.checkFolders();
      if (pin) checkCatalogPin(directory, pin);
      if (!signal.aborted) ignoreObserverRejection(report({ saved, missing, failed }));
    } while (pending && !signal.aborted);
  }
  function rescan(): Promise<void> | undefined {
    if (signal.aborted) return;
    pending = true;
    running ??= reconcile()
      .catch((error) => {
        if (!signal.aborted) ignoreObserverRejection(onError(error));
      })
      .finally(() => {
        running = undefined;
        // A caller may queue work between the last report and this cleanup.
        // Keep their promise pending until the follow-up scan completes.
        if (pending && !signal.aborted) return rescan();
      });
    return running;
  }
  try {
    if (options.existingOnly && db.pendingCopies().length)
      throw Error("Finish pending copies before watching.");
    const watcher = watch(approved, changed);
    watcher.on("error", unavailable);
    let closing: Promise<void> | undefined;
    void rescan();
    return {
      rescan,
      close() {
        if (closing) return closing;
        controller.abort();
        clearTimeout(timer);
        watcher.close();
        closing = (running ?? Promise.resolve()).finally(() => db.close());
        return closing;
      },
    };
  } catch {
    db.close();
    throwSourceUnavailable();
  }
}
