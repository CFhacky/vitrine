import { interleaveHosts } from "@/server/host-scheduler";
import { createFileRoute } from "@tanstack/react-router";
import { encodeImageFrame } from "@/lib/stream-frames";
import { downloadPublicImage } from "@/server/gather.server";

const MAX_URLS = 200;
const DEFAULT_CONCURRENCY = 14;
const MAX_CONCURRENCY = 16;

export const Route = createFileRoute("/api/chapter-stream")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: { urls?: unknown; referer?: unknown; concurrency?: unknown };
        try {
          body = (await request.json()) as { urls?: unknown; referer?: unknown; concurrency?: unknown };
        } catch {
          return Response.json({ error: "Invalid stream request." }, { status: 400 });
        }

        if (!Array.isArray(body.urls) || body.urls.length === 0 || body.urls.length > MAX_URLS) {
          return Response.json({ error: "Provide 1 to 200 image URLs." }, { status: 400 });
        }

        const urls = body.urls.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (urls.length !== body.urls.length) {
          return Response.json({ error: "All image URLs must be non-empty strings." }, { status: 400 });
        }

        const referer = typeof body.referer === "string" && body.referer.length > 0 ? body.referer : undefined;
        const rawConc = typeof body.concurrency === "number" ? body.concurrency : DEFAULT_CONCURRENCY;
        const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(rawConc)));

        const controller = new AbortController();
        const onRequestAbort = () => controller.abort();
        request.signal.addEventListener("abort", onRequestAbort, { once: true });

        const stream = new ReadableStream<Uint8Array>({
          start(streamController) {
            const order = interleaveHosts(urls);
            let cursor = 0;
            let closed = false;

            const safeEnqueue = (chunk: Uint8Array) => {
              if (closed || controller.signal.aborted) return;
              try {
                streamController.enqueue(chunk);
              } catch {
                closed = true;
                controller.abort();
              }
            };

            const worker = async () => {
              while (!closed && !controller.signal.aborted) {
                if (cursor >= order.length) return;
                const index = order[cursor++];
                const url = urls[index];
                if (!url) continue;
                try {
                  const image = await downloadPublicImage(url, referer, controller.signal);
                  const bytes = new Uint8Array(image.body.buffer, image.body.byteOffset, image.body.byteLength);
                  safeEnqueue(
                    encodeImageFrame(
                      { index, url, mime: image.mime, byteLength: bytes.byteLength },
                      bytes,
                    ),
                  );
                } catch (error) {
                  if (controller.signal.aborted) return;
                  const message = error instanceof Error ? error.message : "Could not fetch picture.";
                  safeEnqueue(
                    encodeImageFrame({ index, url, mime: "", byteLength: 0, error: message }),
                  );
                }
              }
            };

            const lanes = Math.min(concurrency, urls.length);
            void Promise.all(Array.from({ length: lanes }, () => worker()))
              .catch(() => undefined)
              .finally(() => {
                request.signal.removeEventListener("abort", onRequestAbort);
                if (!closed && !controller.signal.aborted) {
                  try {
                    streamController.close();
                  } catch {
                    // Already closed.
                  }
                }
              });
          },
          cancel() {
            controller.abort();
            request.signal.removeEventListener("abort", onRequestAbort);
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    },
  },
});
