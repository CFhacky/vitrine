// These are shape checks only. The renderer never imports the host or
// receives a filesystem path. The caller provides one paired session.
import type { openOfflineBook } from "./offline-book.ts";
import type { createOfflineRenderer } from "./offline-renderer.ts";

type Snapshot = Pick<Awaited<ReturnType<typeof openOfflineBook>>, "pages" | "close">;
type Renderer = ReturnType<typeof createOfflineRenderer>;
type Result =
  | { status: "boundary"; skipped: number }
  | { status: "superseded" }
  | {
      status: "shown" | "offline" | "unavailable";
      ordinal: number;
      chapter: number;
      page: number;
      skipped: number;
    };

export function createOfflineReader(book: Snapshot, renderer: Renderer) {
  // Use the requested cursor for fast successive turns. Only a "shown"
  // result denotes a successful paint. Never persist a skipped page as read.
  let cursor = 0;
  let generation = 0;
  let closed = false;

  function rejectTurn(message: string): never {
    // Validation happens before renderer.show. Invalidate the pending
    // result and clear its pixels here, leaving the retry cursor intact.
    generation++;
    renderer.cancel();
    throw Error(message);
  }

  async function visit(ordinal: number, skipped: number): Promise<Result> {
    if (closed) throw Error("Offline reader closed.");
    if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > book.pages.length)
      rejectTurn("Unknown offline page.");
    const request = ++generation;
    cursor = ordinal;
    const { chapter, page, requiresSource } = book.pages[ordinal - 1];
    const location = { ordinal, chapter, page, skipped };
    if (requiresSource) {
      renderer.cancel();
      return { status: "offline", ...location };
    }
    try {
      await renderer.show(ordinal);
    } catch {
      // A missing or damaged managed page is a retryable stop. Never
      // skip corruption or propagate host exception details to the reader.
      if (request !== generation) return { status: "superseded" };
      return { status: "unavailable", ...location };
    }
    if (request !== generation) return { status: "superseded" };
    return { status: "shown", ...location };
  }

  return {
    goTo: (ordinal: number) => visit(ordinal, 0),
    retry: () => visit(cursor, 0),
    async turn(direction: 1 | -1): Promise<Result> {
      if (closed) throw Error("Offline reader closed.");
      if (direction !== 1 && direction !== -1) rejectTurn("Invalid reading direction.");
      let skipped = 0;
      for (let n = cursor + direction; n >= 1 && n <= book.pages.length; n += direction) {
        if (!book.pages[n - 1].requiresSource) return visit(n, skipped);
        skipped++;
      }
      // Preserve the current page when the remaining pages are offline.
      return { status: "boundary", skipped };
    },
    close() {
      if (closed) return;
      closed = true;
      generation++;
      try {
        renderer.dispose();
      } finally {
        book.close();
      }
    },
  };
}
