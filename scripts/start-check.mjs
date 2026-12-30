// Probe the browser's localhost origin without following redirects.
// Exit 2 only if the launcher can start a new IPv4 server on this port.
import { get } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const port = Number(process.argv[2]);
const wait = process.argv.includes("--wait");

// A release-specific readiness check, not authentication of the server.
function isVitrinePage(html) {
  // Match the server-rendered shell before any client hydration. A stale
  // title and description alone also occur on error pages.
  const head = html.match(
    /^\s*<!doctype html>\s*<html\b[^>]*>\s*<head>([\s\S]*?)<\/head>\s*<body>\s*(?:<!--\$-->\s*)?<p role="status">Opening cabinet…<\/p>/i,
  )?.[1];
  if (
    !head?.includes("<title>Vitrine</title>") ||
    !head.includes(
      '<meta name="description" content="A private cabinet for manga chapters gathered from public pages."',
    ) ||
    !/<\/body>\s*<\/html>/i.test(html) ||
    /<base\b|<meta\s[^>]*http-equiv\s*=/i.test(html)
  )
    return false;
  // Both the dev client and the packaged build emit root-relative assets.
  for (const [, path] of html.matchAll(
    /<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["']?([^"'\s>]*)/gi,
  )) {
    if (!/^\/[a-z0-9@_-]/i.test(path)) return false;
  }
  return true;
}

function probe(hostname, timeout = 5000) {
  return new Promise((resolve) => {
    const request = get(
      {
        hostname,
        port,
        path: "/",
        headers: { Host: "localhost:" + port, "Accept-Encoding": "identity" },
        agent: false,
        signal: AbortSignal.timeout(timeout),
      },
      (response) => {
        if (
          hostname === "::1" ||
          response.statusCode !== 200 ||
          response.headers.refresh !== undefined ||
          // A matching shell must render as HTML. Downloads and encoded
          // bodies cannot be verified by this plain UTF-8 probe.
          response.headersDistinct["content-disposition"]?.length > 1 ||
          !/^inline(?:\s*;|$)/i.test(response.headers["content-disposition"] ?? "inline") ||
          !/^identity$/i.test(response.headers["content-encoding"] ?? "identity") ||
          !/^text\/html(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")
        ) {
          resolve("occupied");
          response.destroy();
          return;
        }
        let html = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          html += chunk;
          if (html.length > 256 * 1024) response.destroy();
        });
        response.on("error", () => resolve("occupied"));
        response.on("close", () =>
          resolve(
            response.complete && html.length <= 256 * 1024 && isVitrinePage(html)
              ? "ready"
              : "occupied",
          ),
        );
      },
    );
    request.on("error", (error) => {
      const noIPv6 =
        hostname === "::1" && ["EAFNOSUPPORT", "EADDRNOTAVAIL", "ENETUNREACH"].includes(error.code);
      resolve(error.code === "ECONNREFUSED" || noIPv6 ? "free" : "occupied");
    });
  });
}

async function checkLauncher() {
  const deadline = Date.now() + 30000;
  do {
    // localhost can resolve to either loopback family. Vitrine binds IPv4.
    // Cold Vite startup may take longer than an already running server.
    const timeout = wait ? Math.max(1, deadline - Date.now()) : 5000;
    const v4 = await probe("127.0.0.1", timeout);
    // A second service can start on IPv6 during a slow initial render.
    // Check that alternate localhost destination immediately before handoff.
    const v6 = await probe("::1");
    if (v6 !== "free" || v4 === "occupied") return "occupied";
    if (v4 === "ready") return "ready";
    if (!wait) return "free";
    await delay(500);
  } while (Date.now() < deadline);
  return "timeout";
}

const state = await checkLauncher();
if (state === "occupied") console.error("Port is in use or Vitrine could not be verified.");
if (state === "timeout") console.error("Timed out waiting for Vitrine.");
process.exitCode = state === "ready" ? 0 : state === "free" ? 2 : 1;
