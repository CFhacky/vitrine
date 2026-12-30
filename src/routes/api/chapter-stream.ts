import { chapterResponse } from "@/server/chapter-response";
import { createFileRoute } from "@tanstack/react-router";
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

        const stream = chapterResponse(urls, concurrency, request.signal, (url, signal) =>
          downloadPublicImage(url, referer, signal),
        );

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
