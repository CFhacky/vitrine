import { setTimeout as delay } from "node:timers/promises";
import { hostScheduler } from "./host-scheduler.ts";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import type { LookupOptions } from "node:dns";
import { BlockList, isIP } from "node:net";

const schedule = hostScheduler();
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function bareHost(hostname: string): string {
  return hostname.replace(/\.$/, "").replace(/^\[|\]$/g, "").toLowerCase();
}

function ipv4FromMapped(ip: string): string | null {
  const dotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted) return dotted[1] ?? null;
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex?.[1] || !hex[2]) return null;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function isBlockedIp(ip: string): boolean {
  const raw = bareHost(ip);
  if (!raw || raw.includes("%")) return true;
  const mapped = ipv4FromMapped(raw);
  if (mapped) return isBlockedIpv4(mapped);
  if (isIP(raw) === 4) return isBlockedIpv4(raw);
  if (isIP(raw) === 6) return isBlockedIpv6(raw);
  return true;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  const c = parts[2] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

const v6Block = new BlockList();
v6Block.addAddress("::", "ipv6");
v6Block.addAddress("::1", "ipv6");
v6Block.addSubnet("fc00::", 7, "ipv6");
v6Block.addSubnet("fe80::", 10, "ipv6");
v6Block.addSubnet("ff00::", 8, "ipv6");
v6Block.addSubnet("2001:db8::", 32, "ipv6");

function isBlockedIpv6(ip: string): boolean {
  try {
    return v6Block.check(ip, "ipv6");
  } catch {
    return true;
  }
}

function hostBlocked(hostname: string): boolean {
  const host = bareHost(hostname);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localdomain")) return true;
  if (host === "metadata.google.internal") return true;
  return false;
}

export function parsePublicUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000) {
    throw new Error("Paste a public page or image address.");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("That address could not be read.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Paste a public http(s) page or image address.");
  }
  if (url.username || url.password) {
    throw new Error("Addresses with a username or password are blocked.");
  }
  if (hostBlocked(url.hostname)) {
    throw new Error("Private and local addresses are blocked.");
  }
  if (isIP(bareHost(url.hostname)) && isBlockedIp(bareHost(url.hostname))) {
    throw new Error("Private and local addresses are blocked.");
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) {
    throw new Error("Only standard web ports can be gathered.");
  }
  return url;
}

type Resolved = { address: string; family: 4 | 6 };

const DNS_TTL_MS = 300_000;
const dnsCache = new Map<string, { resolved: Resolved; expiresAt: number }>();

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 48, maxFreeSockets: 24 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 48, maxFreeSockets: 24 });

async function resolvePublic(hostname: string): Promise<Resolved> {
  const host = bareHost(hostname);
  if (hostBlocked(host)) throw new Error("Private and local addresses are blocked.");
  if (isIP(host)) {
    if (isBlockedIp(host)) throw new Error("Private and local addresses are blocked.");
    return { address: host, family: isIP(host) === 6 ? 6 : 4 };
  }
  const now = Date.now();
  const cached = dnsCache.get(host);
  if (cached && cached.expiresAt > now) return cached.resolved;
  let records: { address: string; family: number }[];
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("That host could not be found.");
  }
  const safe = records.filter((record) => !isBlockedIp(record.address));
  const chosen = safe.find((record) => record.family === 4) ?? safe[0];
  if (!chosen) throw new Error("Private and local addresses are blocked.");
  const resolved: Resolved = { address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
  dnsCache.set(host, { resolved, expiresAt: now + DNS_TTL_MS });
  return resolved;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

function pinLookup(address: string, family: number) {
  return (_hostname: string, options: LookupOptions, callback: LookupCallback) => {
    if (options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

function decodeBody(body: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  const enc = (encoding || "").trim().toLowerCase();
  const opts = { maxOutputLength: maxBytes + 1 };
  try {
    if (enc === "gzip" || enc === "x-gzip") return gunzipSync(body, opts);
    if (enc === "br") return brotliDecompressSync(body, opts);
    if (enc === "deflate") return inflateSync(body, opts);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ERR_BUFFER_TOO_LARGE") throw new Error("That response is too large to read.");
    throw new Error("That response could not be read.");
  }
  if (body.length > maxBytes) throw new Error("That file is too large to keep.");
  return body;
}

export type Fetched = {
  status: number;
  finalUrl: string;
  contentType: string;
  body: Buffer | null;
  imageHeader: boolean;
};

function imageHeader(contentType: string, finalUrl: string): boolean {
  const type = contentType.toLowerCase();
  if (type.includes("svg")) return false;
  if (type.startsWith("image/")) return true;
  if (type && !type.startsWith("text/") && !type.includes("html") && !type.includes("xml") && type !== "application/octet-stream") {
    return false;
  }
  return /\.(?:jpe?g|png|gif|webp|avif)(?:$|\?)/i.test(finalUrl);
}

function safeReferer(referer: string | undefined, fallbackOrigin: string): string {
  if (!referer) return `${fallbackOrigin}/`;
  try {
    return parsePublicUrl(referer).href;
  } catch {
    return `${fallbackOrigin}/`;
  }
}

export async function fetchPublic(
  raw: string,
  options: { accept: string; maxBytes: number; prefer: "page" | "image"; referer?: string; signal?: AbortSignal },
): Promise<Fetched> {
  const seen = new Set<string>();
  let current = raw;
  for (let hop = 0; hop <= 4; hop += 1) {
    if (options.signal?.aborted) throw new Error("Request aborted.");
    const url = parsePublicUrl(current);
    if (seen.has(url.href)) throw new Error("That address redirected in a loop.");
    seen.add(url.href);
    let step: Step | null = null;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (options.signal?.aborted) throw new Error("Request aborted.");
      try {
        const got = await schedule(bareHost(url.hostname), options.signal, () => sendOnce(url, options));
        if (got.kind === "done" && (got.status === 429 || got.status >= 500) && attempt < 2) {
          await delay(500 * (attempt + 1), undefined, { signal: options.signal });
          continue;
        }
        step = got;
        lastError = null;
        break;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error("That site could not be reached.");
        if (options.signal?.aborted) throw lastError;
        const transient = /took too long|could not be reached|connection dropped/i.test(lastError.message);
        if (!transient || attempt === 2) throw lastError;
        await delay(400 * (attempt + 1), undefined, { signal: options.signal });
      }
    }
    if (!step) throw lastError ?? new Error("That site could not be reached.");
    if (step.kind === "redirect") {
      current = new URL(step.location, url).href;
      continue;
    }
    return {
      status: step.status,
      finalUrl: url.href,
      contentType: step.contentType,
      body: step.body,
      imageHeader: step.imageHeader,
    };
  }
  throw new Error("That address redirected too many times.");
}

type Step =
  | { kind: "redirect"; location: string }
  | { kind: "done"; retryAfter?: string; status: number; contentType: string; body: Buffer | null; imageHeader: boolean };

function sendOnce(
  url: URL,
  options: { accept: string; maxBytes: number; prefer: "page" | "image"; referer?: string; signal?: AbortSignal },
): Promise<Step> {
  const host = bareHost(url.hostname);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const isHttps = url.protocol === "https:";
  const lib = isHttps ? https : http;
  const agent = isHttps ? httpsAgent : httpAgent;

  return resolvePublic(host).then(
    (resolved) =>
      new Promise<Step>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error("Request aborted."));
          return;
        }
        let settled = false;
        let onAbort: (() => void) | null = null;
        const cleanup = () => {
          if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort);
        };
        const finish = (value: Step) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const req = lib.request(
          {
            protocol: url.protocol,
            hostname: host,
            port,
            agent,
            method: "GET",
            path: `${url.pathname}${url.search}` || "/",
            timeout: 15_000,
            servername: host,
            headers: {
              Host: url.host,
              "User-Agent": UA,
              Accept: options.accept,
              "Accept-Language": "en",
              "Accept-Encoding": options.prefer === "image" ? "identity" : "gzip, deflate, br",
              Referer: safeReferer(options.referer, url.origin),
            },
            lookup: pinLookup(resolved.address, resolved.family),
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const location = res.headers.location;
            if (REDIRECTS.has(status) && location) {
              res.resume();
              finish({ kind: "redirect", location });
              return;
            }
            const contentType = String(res.headers["content-type"] || "").split(";")[0]?.trim() || "";
            if (status === 429 || status >= 500) {
              res.destroy();
              finish({ kind: "done", status, retryAfter: res.headers["retry-after"], contentType, body: null, imageHeader: false });
              return;
            }
            const asImage = options.prefer === "page" && imageHeader(contentType, url.href);
            if (asImage) {
              res.destroy();
              finish({ kind: "done", status, contentType, body: null, imageHeader: true });
              return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total > options.maxBytes) {
                res.destroy();
                fail(new Error(options.prefer === "image" ? "That picture is larger than 12 MB." : "That page is too large to read."));
                return;
              }
              chunks.push(chunk);
            });
            res.on("end", () => {
              try {
                const body = decodeBody(Buffer.concat(chunks), res.headers["content-encoding"], options.maxBytes);
                finish({ kind: "done", status, contentType, body, imageHeader: false });
              } catch (error) {
                fail(error instanceof Error ? error : new Error("That response could not be read."));
              }
            });
            res.on("error", () => fail(new Error("The connection dropped.")));
          },
        );
        req.on("timeout", () => req.destroy(new Error("That site took too long to answer.")));
        req.on("error", (error) => {
          if (error.message === "That site took too long to answer." || error.message === "Request aborted.") {
            fail(error);
            return;
          }
          fail(new Error("That site could not be reached."));
        });
        if (options.signal) {
          onAbort = () => req.destroy(new Error("Request aborted."));
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        req.end();
      }),
  );
}

export function statusMessage(status: number): string {
  if (status === 401 || status === 403) {
    return "That site refused the request. A direct image address, or a file dropped in, will still work.";
  }
  if (status === 404) return "That page was not found.";
  if (status === 429) return "That site asked to slow down. Try again in a moment.";
  if (status >= 500) return "That site returned an error.";
  return "Could not read that page.";
}
