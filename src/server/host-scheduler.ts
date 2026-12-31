// Share limits across streams, direct images and redirects in this server
// process. No URLs, cookies or page bytes are retained between requests.
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT = 10_000;
const NETWORK_RETRY = 400;
const OFFLINE_PAUSE = 30_000;
function transient(error: unknown) {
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
  firstFailure?: number;
  lastFailure?: number;
  offlineUntil?: number;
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
    function pump() {
      clearTimeout(gate.timer);
      const now = Date.now();
      const delay = gate.until - now;
      if (gate.offlineUntil && gate.offlineUntil > now) {
        for (const ticket of gate.waiting.splice(0))
          ticket.fail(Error("This source is unreachable. Retry the incomplete import later."));
      } else if (delay > MAX_WAIT) {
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
      // Measure the quiet interval at admission. A queued page can wait out
      // Retry-After without receiving any evidence of a continuing outage.
      if (gate.lastFailure !== undefined && Date.now() - gate.lastFailure >= MAX_WAIT)
        gate.firstFailure = undefined;
      const reply = await request();
      // A slower sibling may still return after the offline pause starts.
      // Any HTTP response proves reachability. Keep gate.until for pacing.
      gate.firstFailure = undefined;
      gate.offlineUntil = undefined;
      if (reply.kind === "done") {
        if (reply.status === 429 || reply.status >= 500) {
          gate.limit = Math.max(1, Math.floor(gate.limit / 2));
          gate.successes = 0;
          gate.until = Math.max(
            gate.until,
            Date.now() + Math.max(500, retryDelay(reply.retryAfter)),
          );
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
      // Apply the pause before releasing this slot. Backing off only the
      // failing page lets the rest of a chapter flood an unreachable host.
      // A successful probe warms the existing limit back up gradually.
      if (!signal?.aborted && transient(error)) {
        gate.limit = 1;
        gate.successes = 0;
        const now = Date.now();
        gate.until = Math.max(gate.until, now + NETWORK_RETRY);
        gate.lastFailure = now;
        gate.firstFailure ??= now;
        // Otherwise 200 unavailable pages can occupy a stream for nearly
        // four minutes even when every connection fails immediately.
        if (now - gate.firstFailure >= MAX_WAIT) {
          gate.offlineUntil = now + OFFLINE_PAUSE;
          gate.firstFailure = undefined;
        }
      }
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
      if (attempt >= 3 || !transient(reason)) throw reason;
      await sleep(NETWORK_RETRY * attempt, undefined, { signal });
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
