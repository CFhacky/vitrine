import { chapterHost, interleaveHosts } from "./host-scheduler.ts";
import { encodeImageFrame } from "../lib/stream-frames.ts";

type FetchPage = (url: string, signal: AbortSignal) => Promise<{ body: Uint8Array; mime: string }>;

// A lane owns either an active download or an unread frame. Count both
// against the same high water mark, including temporarily slow consumers.
export function chapterResponse(
  urls: string[],
  concurrency: number,
  signal: AbortSignal,
  fetchPage: FetchPage,
) {
  const pending = interleaveHosts(urls).map((index) => ({ index, host: chapterHost(urls[index]) }));
  const busy = new Map<string, number>();
  const downloads = new AbortController();
  let active = 0;
  let stopped = false;
  let output: ReadableStreamDefaultController<Uint8Array>;

  function stop() {
    stopped = true;
    signal.removeEventListener("abort", abort);
    downloads.abort();
  }

  function abort() {
    stop();
    output.error(signal.reason);
  }

  async function send(index: number) {
    const url = urls[index];
    try {
      const image = await fetchPage(url, downloads.signal);
      if (stopped) return;
      const header = { index, url, mime: image.mime, byteLength: image.body.byteLength };
      output.enqueue(encodeImageFrame(header, image.body));
    } catch (error) {
      if (stopped) return;
      const message = error instanceof Error ? error.message : "Could not fetch picture.";
      output.enqueue(encodeImageFrame({ index, url, mime: "", byteLength: 0, error: message }));
    }
  }

  function pump() {
    if (stopped) return;
    while (!stopped && pending.length && active < (output.desiredSize ?? 0)) {
      // Initial round-robin order breaks ties. When one source stalls,
      // refill from a host with fewer outstanding requests first. The
      // manifest is capped at 200 entries, so scanning it is bounded.
      let next = 0;
      let fewest = Infinity;
      for (let i = 0; i < pending.length; i++) {
        const count = busy.get(pending[i].host) ?? 0;
        if (count < fewest) {
          fewest = count;
          next = i;
          if (!count) break;
        }
      }
      const [{ index, host }] = pending.splice(next, 1);
      busy.set(host, fewest + 1);
      active++;
      void send(index).then(
        () => {
          active--;
          busy.set(host, busy.get(host)! - 1);
          pump();
        },
        (error) => {
          if (!stopped) {
            stop();
            output.error(error);
          }
        },
      );
    }
    if (!stopped && !pending.length && !active) {
      stopped = true;
      signal.removeEventListener("abort", abort);
      output.close();
    }
  }

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      },
      pull: pump,
      cancel: stop,
    },
    { highWaterMark: concurrency },
  );
}
