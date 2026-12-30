import { useState, useMemo, useEffect } from "react";
import type { Series } from "@/lib/library";
import {
  decodeSeriesRecords,
  editionIndex,
  saveSeriesRecord,
  SERIES_METADATA_KEY,
  type SeriesMetadata,
  type SeriesRecords,
} from "@/lib/series-metadata";

export function useSeriesMetadata(library: Series[]) {
  const [records, setRecords] = useState<SeriesRecords>({});
  const [error, setError] = useState("");
  useEffect(() => {
    function refresh() {
      try {
        setRecords(
          decodeSeriesRecords(localStorage.getItem(SERIES_METADATA_KEY)),
        );
        setError("");
      } catch {
        setError(
          "Series details could not be read. Check browser storage or restore a backup.",
        );
      }
    }
    refresh();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SERIES_METADATA_KEY) refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  function save(
    shelfId: string,
    previous: SeriesMetadata | undefined,
    draft: SeriesMetadata,
  ) {
    setRecords(saveSeriesRecord(localStorage, shelfId, previous, draft));
  }
  const editions = useMemo(
    () => editionIndex(library, records),
    [library, records],
  );
  return { records, save, error, editions };
}
