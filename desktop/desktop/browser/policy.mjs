// URL, scheme, and connection-time SSRF navigation policy for the built-in native browser.
//
// Enforces:
// - Public http(s) schemes only (blocks file://, chrome://, chrome-extension://, devtools://,
//   javascript:, data:, blob:, ftp:, etc.).
// - Blocks loopback, RFC1918 private networks, CGNAT, link-local / cloud metadata (169.254.169.254),
//   IPv6 loopback/ULA/link-local, IPv4-mapped IPv6 addresses, and local-only hostnames.
// - Resolves DNS addresses before navigation and intercepts requests & redirects via CDP
//   Fetch.enable so HTTP redirects and iframes cannot pivot into localhost or private/metadata networks.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

const BLOCKED_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".home.arpa"];

function parseIpv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isPrivateIpv4(ip) {
  const octets = parseIpv4(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(raw) {
  const clean = raw.split("%")[0].toLowerCase();
  let work = clean;
  const lastColon = work.lastIndexOf(":");
  if (lastColon !== -1 && work.includes(".")) {
    const v4 = parseIpv4(work.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

/** Returns true if `ip` (IPv4 or IPv6) is loopback, private, link-local, metadata, or reserved. */
export function isPrivateOrReservedIp(ip) {
  if (typeof ip !== "string" || !ip.trim()) return true;
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const version = isIP(clean.split("%")[0]);
  if (version === 4) return isPrivateIpv4(clean);
  if (version === 6) {
    const g = expandIpv6(clean);
    if (!g) return true;
    if (g.every((n) => n === 0)) return true;
    if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true;
    const isMappedV4 =
      (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) ||
      (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
    if (isMappedV4) {
      const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
      return isPrivateIpv4(v4);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    if ((g[0] & 0xff00) === 0xff00) return true;
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    return false;
  }
  return true;
}

function isBlockedHostname(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  for (const suffix of BLOCKED_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * Synchronous scheme + literal host check. Throws if the URL is not a valid public http(s) URL.
 */
export function parseAllowedUrl(rawUrl, { allowPrivate = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("URL must be a non-empty http:// or https:// address.");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked URL scheme "${parsed.protocol}". Only http:// and https:// URLs are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate) {
    if (isBlockedHostname(hostname)) {
      throw new Error(`Blocked local or internal host "${hostname}".`);
    }
    if (isIP(hostname) && isPrivateOrReservedIp(hostname)) {
      throw new Error(`Blocked private or reserved IP address "${hostname}".`);
    }
    if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(hostname)) {
      throw new Error(`Blocked numeric host literal "${hostname}".`);
    }
  }
  return parsed;
}

/**
 * Full async navigation guard: checks scheme, hostname, and all DNS-resolved IP addresses.
 */
export async function assertSafeNavigationUrl(rawUrl, { lookup = dnsLookup, allowPrivate = false } = {}) {
  const parsed = parseAllowedUrl(rawUrl, { allowPrivate });
  if (allowPrivate) return parsed.href;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error(`Blocked private or reserved IP address "${hostname}".`);
    }
    return parsed.href;
  }

  let records;
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`Could not resolve host "${hostname}": ${err?.code || err?.message || "DNS error"}`);
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (!list.length) {
    throw new Error(`Host "${hostname}" did not resolve to any IP address.`);
  }
  for (const rec of list) {
    const addr = typeof rec === "string" ? rec : rec?.address;
    if (!addr || isPrivateOrReservedIp(addr)) {
      throw new Error(`Blocked "${hostname}": resolved to private or reserved IP address.`);
    }
  }
  return parsed.href;
}

/**
 * Installs a CDP Fetch.enable guard on a page session that inspects requests (including redirects
 * and iframes) and fails any non-http(s) or private/loopback/metadata target with BlockedByClient.
 */
export async function installNavigationGuard(cdp, sessionId, { lookup = dnsLookup, allowPrivate = false, onBlocked = () => {} } = {}) {
  await cdp.send(
    "Fetch.enable",
    { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
    { sessionId },
  );

  const off = cdp.onEvent(
    (method, params) => {
      if (method !== "Fetch.requestPaused") return;
      const { requestId, request, resourceType } = params;
      const url = request?.url || "";
      void (async () => {
        try {
          const isDoc = resourceType === "Document";
          if (!isDoc && (url.startsWith("data:") || url.startsWith("blob:"))) {
            await cdp.send("Fetch.continueRequest", { requestId }, { sessionId });
            return;
          }
          if (isDoc && url === "about:blank") {
            await cdp.send("Fetch.continueRequest", { requestId }, { sessionId });
            return;
          }
          await assertSafeNavigationUrl(url, { lookup, allowPrivate });
          await cdp.send("Fetch.continueRequest", { requestId }, { sessionId });
        } catch (err) {
          try { onBlocked(url, err?.message || "Blocked by navigation policy"); } catch {}
          try {
            await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, { sessionId });
          } catch {}
        }
      })();
    },
    { sessionId },
  );

  return () => {
    off();
    void cdp.send("Fetch.disable", {}, { sessionId }).catch(() => {});
  };
}
