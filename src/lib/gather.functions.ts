import { createServerFn } from "@tanstack/react-start";
import { gatherPublic } from "@/server/gather.server";
import type { GatherResult } from "@/lib/gather-types";

export type { GatherResult, GatheredImage } from "@/lib/gather-types";

export const gatherPage = createServerFn({ method: "POST" })
  .validator((data: { url: string }) => {
    if (!data || typeof data.url !== "string") {
      throw new Error("Paste a public page or image address.");
    }
    return { url: data.url };
  })
  .handler(async ({ data }): Promise<GatherResult> => {
    return gatherPublic(data.url);
  });
