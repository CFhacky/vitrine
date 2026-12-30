// Share limits across streams, direct images and redirects in this server
// process. No URLs, cookies or page bytes are retained between requests.
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT = 10_000;
const NETWORK_BACKOFF = 400;
function transientNetworkError(error: unknown) {
  return (
    error instanceof Error &&
    /took too long|could not be reached|connection dropped/i.test(error.message)
  );
}

function deferred() {
  return new Error("This source asked to pause. Retry the incomplete import later.");
}

type Reply = { kind: "redirect" } | { kind: "done"; status: number; retryAfter?: string };
type Ticket = { start: () => void; fail: (reason: Error) => void };
type Gate = {
  active: number;
  limit: number;
  successes: number;
  until: number;
  waiting: Ticket[];
  timer?: ReturnType<typeof setTimeout>;
};

export function retryDelay(value: string | undefined, now = Date.now()) {
  if (!value) return 0;
  const raw = value.trim();
  const ms = /^\d+$/.test(raw)
    ? Number(raw) * 1000
    : /^[A-Za-z]{3}, /.test(raw)
      ? Date.parse(raw) - now
      : 0;
  return Number.isNaN(ms) ? 0 : Math.min(86_400_000, Math.max(0, ms));
}

export function hostScheduler() {
  const hosts = new Map<string, Gate>();
  return async function run<T extends Reply>(
    host: string,
    signal: AbortSignal | undefined,
    request: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const gate: Gate = hosts.get(host) ?? {
      active: 0,
      limit: 3,
      successes: 0,
      until: 0,
      waiting: [],
    };
    hosts.set(host, gate);
    function slowDown(delay: number) {
      gate.limit = Math.max(1, Math.floor(gate.limit / 2));
      gate.successes = 0;
      gate.until = Math.max(gate.until, Date.now() + delay);
    }
    function pump() {
      clearTimeout(gate.timer);
      const delay = gate.until - Date.now();
      if (delay > MAX_WAIT) {
        for (const ticket of gate.waiting.splice(0)) ticket.fail(deferred());
      }
      if (!gate.waiting.length && !gate.active) {
        gate.timer = setTimeout(() => hosts.delete(host), Math.max(60_000, delay));
        gate.timer.unref();
      } else if (gate.waiting.length && delay > 0) {
        gate.timer = setTimeout(pump, delay);
      } else if (delay <= 0) {
        while (gate.active < gate.limit && gate.waiting.length) {
          gate.active++;
          gate.waiting.shift()!.start();
        }
      }
    }
    await new Promise<void>((resolve, reject) => {
      const detach = () => signal?.removeEventListener("abort", abort);
      const ticket: Ticket = {
        start() {
          detach();
          resolve();
        },
        fail(error) {
          detach();
          reject(error);
        },
      };
      function abort() {
        const index = gate.waiting.indexOf(ticket);
        if (index !== -1) gate.waiting.splice(index, 1);
        ticket.fail(signal!.reason);
        pump();
      }
      signal?.addEventListener("abort", abort, { once: true });
      gate.waiting.push(ticket);
      pump();
    });
    try {
      signal?.throwIfAborted();
      const reply = await request();
      if (reply.kind === "done") {
        if (reply.status === 429 || reply.status >= 500) {
          slowDown(Math.max(500, retryDelay(reply.retryAfter)));
        } else if (
          reply.status >= 200 &&
          reply.status < 300 &&
          Date.now() >= gate.until &&
          ++gate.successes >= gate.limit * 2
        ) {
          gate.limit = Math.min(5, gate.limit + 1);
          gate.successes = 0;
        }
      }
      return reply;
    } catch (error) {
      // Backing off only the failed request would dispatch the next page
      // immediately on an unavailable host. User cancellation stays local.
      if (!signal?.aborted && transientNetworkError(error)) slowDown(NETWORK_BACKOFF);
      throw error;
    } finally {
      gate.active--;
      pump();
    }
  };
}

export function chapterHost(url: string) {
  return URL.parse(url)?.hostname.toLowerCase().replace(/\.$/, "") ?? "";
}

// Interleave hosts before filling stream lanes. Frame indexes must still
// match the original manifest regardless of download completion order.
export function interleaveHosts(urls: string[]) {
  const buckets = new Map<string, number[]>();
  urls.forEach((url, index) => {
    const host = chapterHost(url);
    if (!buckets.has(host)) buckets.set(host, []);
    buckets.get(host)!.push(index);
  });
  const order: number[] = [];
  while (buckets.size)
    for (const [host, indices] of buckets) {
      order.push(indices.shift()!);
      if (!indices.length) buckets.delete(host);
    }
  return order;
}

// Keep one budget per redirect hop. All attempts, including network retries,
// rejoin the same per-host queue as requests from other imports.
export async function requestWithRetries<T extends Reply>(
  schedule: ReturnType<typeof hostScheduler>,
  host: string,
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let reply: T;
    try {
      reply = await schedule(host, signal, request);
    } catch (error) {
      signal?.throwIfAborted();
      const reason = error instanceof Error ? error : new Error("That site could not be reached.");
      if (attempt >= 3 || !transientNetworkError(reason)) throw reason;
      await sleep(NETWORK_BACKOFF * attempt, undefined, { signal });
      continue;
    }
    if (reply.kind !== "done" || (reply.status !== 429 && reply.status < 500)) return reply;
    // Decide before backoff so an eleven-second pause on attempt two
    // cannot turn into a ten-second automatic wait.
    if (retryDelay(reply.retryAfter) > MAX_WAIT) throw deferred();
    if (attempt >= 3) return reply;
    await sleep(500 * attempt, undefined, { signal });
  }
}
