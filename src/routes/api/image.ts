import { createFileRoute } from "@tanstack/react-router";
import { downloadPublicImage } from "@/server/gather.server";

export const Route = createFileRoute("/api/image")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const raw = params.get("url");
        const ref = params.get("ref") || undefined;
        if (!raw) return Response.json({ error: "Missing picture address." }, { status: 400 });
        try {
          const image = await downloadPublicImage(raw, ref, request.signal);
          return new Response(new Uint8Array(image.body), {
            status: 200,
            headers: {
              "Content-Type": image.mime,
              "Content-Length": String(image.body.byteLength),
              "Cache-Control": "private, max-age=300",
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": "default-src 'none'; sandbox",
            },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Could not fetch that picture.";
          return Response.json({ error: message }, { status: 400 });
        }
      },
    },
  },
});
