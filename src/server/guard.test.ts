import assert from "node:assert/strict";
import test from "node:test";
import { isBlockedIp, parsePublicUrl } from "./guard.server.ts";

test("blocks private and local addresses", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.8", "172.16.4.1", "169.254.169.254", "0.0.0.0", "::1", "fe80::1", "fd00::1"]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  assert.equal(isBlockedIp("8.8.8.8"), false);
  assert.equal(isBlockedIp("1.1.1.1"), false);
  assert.equal(isBlockedIp("2606:4700:4700::1111"), false);
});

test("blocks mapped loopback", () => {
  assert.equal(isBlockedIp("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedIp("::ffff:7f00:1"), true);
});

test("rejects non-public URLs", () => {
  assert.throws(() => parsePublicUrl("http://127.0.0.1/secret"), /Private/);
  assert.throws(() => parsePublicUrl("http://localhost/x"), /Private/);
  assert.throws(() => parsePublicUrl("file:///etc/passwd"), /http/);
  assert.throws(() => parsePublicUrl("http://user:pass@example.com/a"), /password/);
  assert.throws(() => parsePublicUrl("https://example.com:8443/a"), /ports/);
  const url = parsePublicUrl("example.com/art");
  assert.equal(url.href, "https://example.com/art");
});
