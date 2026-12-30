import { watch } from "node:fs";
import { readdir } from "node:fs/promises";
import { openLocalLibrary } from "./local-library.ts";

export type ScanResult = { saved: number; missing: string[]; failed: string[] };

// Evaluate one opt-in folder per worker. Treat file events only as hints.
// Reconcile against the durable catalog after startup and a quiet period.
// Never delete an original when a rename or disconnection is observed.
export async function watchFolder(
  directory: string,
  source: string,
  mode: "copy" | "reference",
  report: (result: ScanResult) => void,
  onError: (error: unknown) => void,
) {
  const db = await openLocalLibrary(directory, source);
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let running: Promise<void> | undefined;
  async function reconcile() {
    do {
      pending = false;
      const files = (await readdir(source, { withFileTypes: true }))
        .filter(
          (file) =>
            file.isFile() &&
            !file.name.startsWith(".") &&
            /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name),
        )
        .map((file) => file.name)
        .sort();
      if (files.length > 4096) throw Error("Watch a folder containing at most 4,096 images.");
      const names = new Set(files);
      const missing = db
        .list()
        .map((entry) => String(entry.name))
        .filter((name) => !names.has(name));
      const failed: string[] = [];
      let saved = 0;
      for (const name of files) {
        signal.throwIfAborted();
        try {
          saved += await db.ingest([name], mode, signal);
        } catch (error) {
          signal.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw error;
          failed.push(name);
        }
      }
      if (!signal.aborted) report({ saved, missing, failed });
    } while (pending && !signal.aborted);
  }
  function rescan(): Promise<void> | undefined {
    if (signal.aborted) return;
    pending = true;
    running ??= reconcile()
      .catch((error) => {
        if (!signal.aborted) onError(error);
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
    const watcher = watch(source, () => {
      if (signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(rescan, 150);
    });
    watcher.on("error", onError);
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
  } catch (error) {
    db.close();
    throw error;
  }
}
