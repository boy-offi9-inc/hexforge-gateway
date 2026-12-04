import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * SSRF guard for outbound fetches driven by user-supplied URLs (currently the
 * apkmcp agent's payload.baseUrl). The Gateway runs on devices with access to
 * adb, the filesystem and local services, so an attacker-controlled baseUrl
 * must not be able to steer an authenticated POST at loopback, private
 * network ranges, or link-local metadata services.
 *
 * Design notes:
 *  - Scheme must be http or https; anything else (file:, gopher:, ...) is
 *    refused outright.
 *  - Every address the hostname resolves to is checked, not just the first -
 *    DNS rebinding via a multi-answer response shouldn't slip through.
 *  - DNS resolution is injectable so tests never touch the network.
 *  - An allowlist option exists for deliberately-local callers (the apkmcp
 *    agent uses it only for its built-in DEFAULT_BASE_URL, which points at
 *    the device's own MT Manager). Wiring an env-based override
 *    (e.g. HEXFORGE_URL_GUARD_ALLOWED_HOSTS) into config.ts comes later -
 *    this module intentionally takes it as a plain option parameter for now.
 */

export interface UrlGuardOptions {
  /**
   * Hostnames (case-insensitive, exact match) that are allowed even though
   * they resolve to a private/loopback address. Defaults to none.
   */
  allowedHosts?: string[];
  /**
   * DNS resolver override; defaults to node:dns lookup with { all: true }.
   * Injected by tests so they never hit the network.
   */
  resolve?: (hostname: string) => Promise<string[]>;
}

const BLOCKED_IPV4_RANGES: [string, string][] = [
  ["0.0.0.0", "0.255.255.255"], // "this network" / unspecified
  ["10.0.0.0", "10.255.255.255"], // private
  ["100.64.0.0", "100.127.255.255"], // CGNAT (Tailscale & friends)
  ["127.0.0.0", "127.255.255.255"], // loopback
  ["169.254.0.0", "169.254.255.255"], // link-local
  ["172.16.0.0", "172.31.255.255"], // private
  ["192.168.0.0", "192.168.255.255"], // private
];

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".");
  if (parts.length !== 4) return -1;
  let n = 0;
  for (const part of parts) {
    const v = Number(part);
    if (!Number.isInteger(v) || v < 0 || v > 255) return -1;
    n = n * 256 + v;
  }
  return n;
}

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n < 0) return true; // malformed -> refuse
  return BLOCKED_IPV4_RANGES.some(([lo, hi]) => n >= ipv4ToInt(lo) && n <= ipv4ToInt(hi));
}

function ipv6ToBigInt(address: string): bigint | null {
  const addr = address.split("%")[0]?.toLowerCase() ?? address.toLowerCase();
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (s: string) => (s === "" ? [] : s.split(":"));
  const head = parseGroups(halves[0] ?? "");
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups =
    halves.length === 2 ? [...head, ...Array(missing).fill("0"), ...tail] : head;
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (g.length > 4) return null;
    const v = parseInt(g, 16);
    if (Number.isNaN(v)) return null;
    n = (n << 16n) | BigInt(v);
  }
  return n;
}

function isBlockedIpv6(address: string): boolean {
  const n = ipv6ToBigInt(address);
  if (n === null) return true; // malformed -> refuse
  if (n === 0n || n === 1n) return true; // unspecified / loopback
  // IPv4-mapped (::ffff:a.b.c.d) - judge the embedded IPv4 address.
  if ((n >> 32n) === 0xffffn) {
    const v = Number(n & 0xffffffffn);
    const ip = [24, 16, 8, 0].map((s) => (v >>> s) & 255).join(".");
    return isBlockedIpv4(ip);
  }
  const top16 = Number(n >> 112n);
  if ((top16 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((top16 & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  return false;
}

function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true; // not an IP literal -> refuse
}

/**
 * Validates that `raw` is an http(s) URL whose every resolved address is
 * public. Returns the URL string unchanged when safe; otherwise throws an
 * Error with a message that names what was refused and why.
 */
export async function assertPublicHttpUrl(
  raw: string,
  options: UrlGuardOptions = {},
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Refusing to fetch an invalid URL: ${JSON.stringify(raw.slice(0, 200))}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Refusing to fetch ${JSON.stringify(parsed.protocol)} URL - only http: and https: are allowed (${JSON.stringify(raw.slice(0, 200))})`,
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  const allowedHosts = (options.allowedHosts ?? []).map((h) => h.toLowerCase());
  if (allowedHosts.includes(hostname)) return parsed.toString();

  if (isIP(hostname.replace(/^\[|\]$/g, ""))) {
    const address = hostname.replace(/^\[|\]$/g, "");
    if (isBlockedAddress(address)) {
      throw new Error(
        `Refusing to fetch a non-public address (${address}) - loopback, private, link-local and CGNAT ranges are blocked to prevent SSRF.`,
      );
    }
    return parsed.toString();
  }

  const resolve =
    options.resolve ?? (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));

  let addresses: string[];
  try {
    addresses = await resolve(hostname);
  } catch (err) {
    throw new Error(
      `Refusing to fetch ${JSON.stringify(hostname)}: DNS resolution failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  if (addresses.length === 0) {
    throw new Error(`Refusing to fetch ${JSON.stringify(hostname)}: it resolved to no addresses`);
  }

  const blocked = addresses.find((address) => isBlockedAddress(address));
  if (blocked) {
    throw new Error(
      `Refusing to fetch ${JSON.stringify(hostname)}: it resolves to a non-public address (${blocked}) - loopback, private, link-local and CGNAT ranges are blocked to prevent SSRF.`,
    );
  }

  return parsed.toString();
}
