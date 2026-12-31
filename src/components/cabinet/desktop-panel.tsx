import * as Dialog from "@radix-ui/react-dialog";
import { HardDrive, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./button";
import { dialogFocus } from "./dialog-focus";

type DesktopStats = {
  pages: number;
  managed: number;
  references: number;
  pendingJobs: number;
  pendingPages: number;
};

type DesktopInfo = {
  catalogName: string;
  sourceName: string;
  watching: boolean;
  copying: boolean;
  readerOpen: boolean;
  stats: DesktopStats | null;
};

type DesktopStatusEvent = {
  kind: "info" | "copy" | "watch" | "success" | "error";
  message: string;
  saved?: number;
  stats?: DesktopStats | null;
};

type VitrineDesktopBridge = {
  info: () => Promise<DesktopInfo>;
  pickCatalog: () => Promise<DesktopInfo>;
  pickSource: () => Promise<DesktopInfo>;
  importFolder: (mode: "copy" | "reference") => Promise<DesktopInfo>;
  stopCopy: () => Promise<DesktopInfo>;
  startWatch: (mode: "copy" | "reference") => Promise<DesktopInfo>;
  stopWatch: () => Promise<DesktopInfo>;
  verify: () => Promise<{
    report: { verified: number; missing: number; mismatched: number; unreadable: number };
    info: DesktopInfo;
  }>;
  openReader: () => Promise<DesktopInfo>;
  exportBackup: () => Promise<{ exported: boolean; fileName?: string; bytes?: number }>;
  onStatus: (listener: (event: DesktopStatusEvent) => void) => () => void;
};

declare global {
  interface Window {
    vitrineDesktop?: VitrineDesktopBridge;
  }
}

export function DesktopPanel() {
  const bridge = typeof window === "undefined" ? undefined : window.vitrineDesktop;
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge
      .info()
      .then((next) => {
        if (active) setInfo(next);
      })
      .catch(() => {});
    const off = bridge.onStatus((event) => {
      setStatus(event.message);
      if (event.stats) {
        setInfo((prev) => (prev ? { ...prev, stats: event.stats ?? prev.stats } : prev));
      }
    });
    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  if (!bridge) return null;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Desktop action failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          void bridge
            .info()
            .then(setInfo)
            .catch(() => {});
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button" aria-label="Desktop library" title="Desktop disk library">
          <HardDrive size={19} />
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <Dialog.Content
          {...dialogFocus}
          className="fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[min(32rem,calc(100%-1.5rem))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-auto rounded-lg border border-line bg-surface p-5 text-fg shadow-xl"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <Dialog.Title className="font-display text-xl font-semibold">
                Desktop library
              </Dialog.Title>
              <Dialog.Description className="text-sm text-muted">
                Manage a direct-to-disk SQLite catalog, watched folder, background copies, and offline disk reader.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close desktop library"
                className="grid size-10 shrink-0 place-items-center rounded border border-muted bg-bg text-fg"
              >
                <X size={18} />
              </button>
            </Dialog.Close>
          </div>

          <div className="grid gap-3 rounded border border-line bg-bg p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words">
                <strong>Catalog:</strong> {info?.catalogName || "Not selected"}
              </span>
              <Button
                tone="quiet"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const next = await bridge.pickCatalog();
                    setInfo(next);
                  })
                }
              >
                Choose catalog folder
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words">
                <strong>Source:</strong> {info?.sourceName || "Not selected"}
              </span>
              <Button
                tone="quiet"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const next = await bridge.pickSource();
                    setInfo(next);
                  })
                }
              >
                Choose source folder
              </Button>
            </div>
          </div>

          {info?.stats && (
            <p className="text-sm text-muted">
              {info.stats.pages} pages · {info.stats.managed} managed copies · {info.stats.references} linked · {info.stats.pendingJobs} pending jobs
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy || !info?.catalogName || !info?.sourceName}
              onClick={() =>
                void run(async () => {
                  setInfo(await bridge.importFolder("copy"));
                })
              }
            >
              Copy to disk
            </Button>
            <Button
              tone="quiet"
              disabled={busy || !info?.catalogName || !info?.sourceName}
              onClick={() =>
                void run(async () => {
                  setInfo(await bridge.importFolder("reference"));
                })
              }
            >
              Index in place
            </Button>
            {info?.copying && (
              <Button
                tone="danger"
                onClick={() =>
                  void run(async () => {
                    setInfo(await bridge.stopCopy());
                  })
                }
              >
                Stop copy
              </Button>
            )}
            <Button
              tone="quiet"
              disabled={busy || (!info?.watching && (!info?.catalogName || !info?.sourceName))}
              onClick={() =>
                void run(async () => {
                  setInfo(info?.watching ? await bridge.stopWatch() : await bridge.startWatch("copy"));
                })
              }
            >
              {info?.watching ? "Stop watching" : "Watch folder"}
            </Button>
            <Button
              tone="quiet"
              disabled={busy || !info?.catalogName}
              onClick={() =>
                void run(async () => {
                  const { info: next } = await bridge.verify();
                  setInfo(next);
                })
              }
            >
              Verify originals
            </Button>
            <Button
              tone="quiet"
              disabled={busy || !info?.catalogName}
              onClick={() =>
                void run(async () => {
                  setInfo(await bridge.openReader());
                })
              }
            >
              Open offline reader
            </Button>
            <Button
              tone="quiet"
              disabled={busy || !info?.catalogName}
              onClick={() =>
                void run(async () => {
                  await bridge.exportBackup();
                })
              }
            >
              Export .vitrine backup
            </Button>
          </div>

          <p role="status" className="min-h-5 text-sm break-words text-fg">
            {status}
          </p>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
