import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { SaveDesk } from "@/components/cabinet/save-desk";
import type { NamedFile } from "@/lib/export-set";
import { readSaveFiles, SAVE_CHANNEL } from "@/lib/save-channel";

export const Route = createFileRoute("/save")({
  component: SaveWindow,
});

function SaveWindow() {
  const [label, setLabel] = useState("Vitrine");
  const [files, setFiles] = useState<NamedFile[] | null>(null);
  const [alone, setAlone] = useState(false);

  useEffect(() => {
    if (!window.opener) {
      setAlone(true);
      return;
    }
    let stopped = false;
    let ping = 0;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== window.opener) return;
      const handoff = readSaveFiles(event.data);
      if (!handoff) return;
      stopped = true;
      window.clearInterval(ping);
      setLabel(handoff.label || "Vitrine");
      setFiles(handoff.files);
    };
    window.addEventListener("message", onMessage);
    const pingTimer = window.setInterval(() => {
      if (stopped || !window.opener || window.opener.closed) return;
      window.opener.postMessage({ channel: SAVE_CHANNEL, type: "ready" }, window.location.origin);
    }, 300);
    ping = pingTimer;
    window.opener.postMessage({ channel: SAVE_CHANNEL, type: "ready" }, window.location.origin);
    return () => {
      stopped = true;
      window.removeEventListener("message", onMessage);
      window.clearInterval(pingTimer);
    };
  }, []);

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-6 bg-bg px-6 py-8 text-fg">
      <header>
        <h1 className="text-2xl">Save</h1>
      </header>
      {files ? (
        <SaveDesk label={label} files={files} />
      ) : (
        <p className="text-sm text-muted">
          {alone
            ? "Go back to the cabinet and press To folder. This window only receives that handoff."
            : "Waiting for the cabinet to hand over the pictures."}
        </p>
      )}
    </main>
  );
}
