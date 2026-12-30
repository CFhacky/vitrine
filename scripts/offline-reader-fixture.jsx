import { createRoot } from "react-dom/client";
import { OfflineReaderView } from "../src/desktop/offline-reader-view.tsx";

const root = createRoot(document.getElementById("app"));
root.render(
  <OfflineReaderView
    pages={window.fixturePages}
    read={
      window.fixtureBlob ??
      (async (ordinal, signal) => {
        signal.throwIfAborted();
        const cancel = () => window.cancelFixturePage();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          const result = await window.readFixturePage(ordinal);
          signal.throwIfAborted();
          if (!result) throw Error("Page unavailable");
          return new Blob([result.bytes], { type: result.mime });
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      })
    }
    onClose={() => {
      root.unmount();
      window.previewClosed = true;
    }}
  />,
);
