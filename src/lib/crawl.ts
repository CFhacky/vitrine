export type Frame = { url: string; depth: number };

/** Deepest page that will still be opened. The pasted page is depth 0. A next-chapter chain needs one hop per chapter. */
export const CRAWL_DEPTH = 240;
export const CRAWL_FRONTIER = 500;

/**
 * Recursive step of a depth-first crawl.
 * `follow` is already ordered next-link first, then the other same-section links.
 * Returns the pages a recursive call would visit, in that order.
 * Stops at `maxDepth` so a branch cannot wander forever.
 */
export function descend(
  depth: number,
  follow: readonly string[],
  seen: ReadonlySet<string>,
  maxDepth = CRAWL_DEPTH,
): Frame[] {
  if (depth >= maxDepth) return [];
  const frames: Frame[] = [];
  const local = new Set<string>();
  for (const url of follow) {
    if (!url || seen.has(url) || local.has(url)) continue;
    local.add(url);
    frames.push({ url, depth: depth + 1 });
  }
  return frames;
}

/** Push a descent onto a stack so the first frame is popped first, and high-priority links survive a full frontier. */
export function pushDescent(stack: Frame[], frames: readonly Frame[], seen: Set<string>, limit = CRAWL_FRONTIER) {
  const accepted: Frame[] = [];
  for (const frame of frames) {
    if (seen.has(frame.url)) continue;
    accepted.push(frame);
    if (stack.length + accepted.length >= limit) break;
  }
  for (let index = accepted.length - 1; index >= 0; index -= 1) {
    const frame = accepted[index];
    if (!frame) continue;
    seen.add(frame.url);
    stack.push(frame);
  }
}

/** Visit order of a depth-first recursion over an already-parsed link tree. */
export function walkOrder(
  tree: Readonly<Record<string, readonly string[]>>,
  start: string,
  maxDepth = CRAWL_DEPTH,
  maxPages = 16,
): string[] {
  const seen = new Set<string>([start]);
  const stack: Frame[] = [];
  pushDescent(stack, descend(0, tree[start] ?? [], seen, maxDepth), seen);
  const order = [start];
  while (stack.length > 0 && order.length < maxPages) {
    const frame = stack.pop();
    if (!frame) break;
    order.push(frame.url);
    pushDescent(stack, descend(frame.depth, tree[frame.url] ?? [], seen, maxDepth), seen);
  }
  return order;
}
