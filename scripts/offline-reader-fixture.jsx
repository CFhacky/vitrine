import { createRoot } from "react-dom/client";
import { OfflineReaderView } from "../src/desktop/offline-reader-view.tsx";

const root = createRoot(document.getElementById("app"));
root.render(
  <OfflineReaderView
    pages={window.fixturePages}
    initialOrdinal={window.fixtureStart}
    progressUnavailable={window.fixtureReadOnly}
    onShown={window.fixtureShown}
    read={
      window.fixtureBlob ??
      (async (ordinal) => {
        const result = await window.readFixturePage(ordinal);
        if (!result) throw Error("Page unavailable");
        return new Blob([result.bytes], { type: result.mime });
      })
    }
    onClose={() => {
      root.unmount();
      window.previewClosed = true;
    }}
  />,
);
