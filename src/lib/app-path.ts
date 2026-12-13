import { previewPathPrefix } from "@/lib/preview-path-prefix";

/** Prefix same-origin fetches when the preview is served under a path. */
export function appPath(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (typeof window === "undefined") return normalized;
  const prefix = previewPathPrefix(window.location.hostname, window.location.pathname);
  return prefix ? `${prefix}${normalized}` : normalized;
}
