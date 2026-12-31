import { detachStoredBlobs } from "./page-digest.ts";

// WebKit can retain every external Blob file after IDBObjectStore.clear(),
// even across a restart. Individual deletes release the backing files.
// Read only keys and keep each batch in the caller's write transaction.
// Queue replacement records only after the final delete, so the next
// getAllKeys cannot accidentally pick up a newly inserted row.
export function clearBlobStore(store: IDBObjectStore, after?: () => void) {
  if (!detachStoredBlobs()) {
    store.clear();
    after?.();
    return;
  }
  const batch = 256;
  function removeBatch() {
    const request = store.getAllKeys(undefined, batch);
    request.onsuccess = () => {
      try {
        for (const key of request.result) store.delete(key);
        if (request.result.length === batch) removeBatch();
        else after?.();
      } catch {
        // A synchronous failure while queuing a delete or replacement must
        // roll back prior batches, including writes to other stores.
        store.transaction.abort();
      }
    };
  }
  removeBatch();
}
